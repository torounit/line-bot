import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LineChatAgent } from '../src/agent'
import {
  cleanupAgents,
  failingModel,
  reasoningModel,
  stub,
  stubModel,
  stubModelWithCalls,
  textModel,
} from './helpers/agent-stub'
import { type CapturedRequest, stubLineApi } from './helpers/fetch-stub'

const REPLY_URL = 'https://api.line.me/v2/bot/message/reply'
const HOUR = 60 * 60 * 1000

const replyTexts = (calls: CapturedRequest[]): string[] =>
  calls
    .filter((c) => c.url === REPLY_URL)
    .map((c) => (c.body as { messages: { text: string }[] }).messages[0].text)

/**
 * 1 ターンを走らせて返信本文を返す。
 * 生成と返信は alarm の中で行われるので、依頼 → 発火 → 返信の到着まで待つ。
 * schedule(0) はほぼ即時なので miniflare が自発的に発火する場合もあり、
 * 発火経路は問わず返信が増えたことだけを見る。
 */
const conversation = (agent: DurableObjectStub<LineChatAgent>, calls: CapturedRequest[]) => {
  // calls は複数の会話で共有されることがあるので、作成時点の件数を起点にする。
  let replies = replyTexts(calls).length
  return async (text: string, now = Date.now()): Promise<string> => {
    await agent.startTurn({
      text,
      replyToken: `tok-${replies}`,
      eventId: crypto.randomUUID(),
      now,
    })
    await runDurableObjectAlarm(agent)
    replies += 1
    await vi.waitFor(() => expect(replyTexts(calls)).toHaveLength(replies))
    return replyTexts(calls)[replies - 1]
  }
}

afterEach(async () => {
  await cleanupAgents()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('LineChatAgent#startTurn', () => {
  it('生成を待たずに返り、その時点では返信していない', async () => {
    const agent = await stubModel('user:U1', textModel('返事'))
    const { calls } = stubLineApi()

    await agent.startTurn({ text: 'やあ', replyToken: 'tok', eventId: 'evt-1', now: Date.now() })

    expect(calls).toHaveLength(0)
  })

  it('アラームの発火で生成した返答を返信する', async () => {
    const agent = await stubModel('user:U1', textModel('こんにちは、AI です'))
    const { calls } = stubLineApi()

    expect(await conversation(agent, calls)('やあ')).toBe('こんにちは、AI です')
  })

  it('生成が失敗してもフォールバック文言で返信する', async () => {
    const agent = await stubModel('user:U1', failingModel())
    const { calls } = stubLineApi()

    expect(await conversation(agent, calls)('やあ')).toContain('うまく返事ができませんでした')
  })

  // LINE は空のテキストメッセージを受け付けない。
  it('モデルが空文字を返してもフォールバック文言で返信する', async () => {
    const agent = await stubModel('user:U1', textModel(''))
    const { calls } = stubLineApi()

    expect(await conversation(agent, calls)('やあ')).toContain('うまく返事ができませんでした')
  })

  // schedule のリトライ既定は 3 回で、そのままだと LINE へ重複送信される。
  it('生成が失敗しても返信は 1 回だけ', async () => {
    const agent = await stubModel('user:U1', failingModel())
    const { calls } = stubLineApi()
    await conversation(agent, calls)('やあ')

    // 追加のアラームを走らせても再送されないこと。
    await runDurableObjectAlarm(agent)
    expect(replyTexts(calls)).toHaveLength(1)
  })

  it('返答の前後の空白を落とす', async () => {
    const agent = await stubModel('user:U1', textModel('\n  はい  \n'))
    const { calls } = stubLineApi()

    expect(await conversation(agent, calls)('やあ')).toBe('はい')
  })

  it('5000 文字を超える返答は切り詰める', async () => {
    const agent = await stubModel('user:U1', textModel('あ'.repeat(6000)))
    const { calls } = stubLineApi()

    expect(await conversation(agent, calls)('やあ')).toHaveLength(5000)
  })

  it('長い日本語の返答が文字化けしない', async () => {
    // 平文 Response 経路はチャンク境界でマルチバイト文字を壊すため、その回帰テスト。
    const agent = await stubModel('user:U1', textModel('あ'.repeat(3000)))
    const { calls } = stubLineApi()

    const reply = await conversation(agent, calls)('やあ')
    expect(reply).toBe('あ'.repeat(3000))
    expect(reply).not.toContain('�')
  })

  it('モデルに Anthropic の web 検索ツールを渡す', async () => {
    const { target, model } = await stubModelWithCalls('user:U1', 'はい')
    const { calls } = stubLineApi()

    await conversation(target, calls)('最新のニュースは？')

    expect(model.doStreamCalls[0].tools).toEqual([
      expect.objectContaining({ type: 'provider', id: 'anthropic.web_search_20260209' }),
    ])
  })
})

describe('LineChatAgent の再送の扱い', () => {
  it('同じ eventId の依頼は 2 回目を受け付けない', async () => {
    const agent = await stubModel('user:U1', textModel('返事'))
    stubLineApi()
    const request = { text: 'やあ', replyToken: 'tok', eventId: 'evt-1', now: Date.now() }

    expect(await agent.startTurn(request)).toBe(true)
    expect(await agent.startTurn(request)).toBe(false)
  })

  it('再送されたイベントでは生成も返信もしない', async () => {
    const { target, model } = await stubModelWithCalls('user:U1', '返事')
    const { calls } = stubLineApi()
    const request = { text: 'やあ', replyToken: 'tok', eventId: 'evt-1', now: Date.now() }

    await target.startTurn(request)
    await runDurableObjectAlarm(target)
    await vi.waitFor(() => expect(replyTexts(calls)).toHaveLength(1))
    await target.startTurn({ ...request, replyToken: 'tok-redelivered' })
    // 「何も起きない」は待ち切れないので、後続の正規のターンを流して
    // 再送ぶんが割り込んでいないことを確かめる（ターンは DO 内で直列に進む）。
    await target.startTurn({ ...request, replyToken: 'tok-next', eventId: 'evt-2' })
    await runDurableObjectAlarm(target)
    await vi.waitFor(() => expect(replyTexts(calls)).toHaveLength(2))

    const replyTokens = calls
      .filter((c) => c.url === REPLY_URL)
      .map((c) => (c.body as { replyToken: string }).replyToken)
    expect(replyTokens).toEqual(['tok', 'tok-next'])
    expect(model.doStreamCalls).toHaveLength(2)
    // 再送の発言は履歴に入っていない。
    expect(model.doStreamCalls[1].prompt.map((m) => m.role)).toEqual([
      'system',
      'user',
      'assistant',
      'user',
    ])
  })

  // alarm は少なくとも 1 回の実行しか保証しないので、同じ依頼で runTurn が重ねて呼ばれうる。
  it('同じ依頼で runTurn が重ねて呼ばれても、生成と返信は 1 回だけ', async () => {
    const { target, model } = await stubModelWithCalls('user:U1', '返事')
    const { calls } = stubLineApi()
    const request = { text: 'やあ', replyToken: 'tok', eventId: 'evt-1', now: Date.now() }

    await Promise.all([target.runTurn(request), target.runTurn(request)])

    expect(replyTexts(calls)).toEqual(['返事'])
    expect(model.doStreamCalls).toHaveLength(1)
  })

  // started_at 列を足す前に作られた表が、本番の DO に残っている。
  it('started_at 列の無い古い表でも、記録を引き継いで動く', async () => {
    const now = Date.now()
    // 表はコンストラクタで作られるので、古い形に作り直してから DO を再起動させる。
    await runInDurableObject(stub('user:U1'), (_instance, state) => {
      state.storage.sql.exec('DROP TABLE line_processed_events')
      state.storage.sql.exec(`CREATE TABLE line_processed_events (
        event_id TEXT PRIMARY KEY,
        received_at INTEGER NOT NULL
      )`)
      state.storage.sql.exec(
        'INSERT INTO line_processed_events (event_id, received_at) VALUES (?, ?)',
        'evt-old',
        now,
      )
    })
    await runInDurableObject(stub('user:U1'), (_instance, state) => state.abort()).catch(() => {})
    const { target, model } = await stubModelWithCalls('user:U1', '返事')
    const { calls } = stubLineApi()
    const request = { text: 'やあ', replyToken: 'tok', eventId: 'evt-old', now }

    expect(await target.startTurn(request)).toBe(false)
    await Promise.all([target.runTurn(request), target.runTurn(request)])

    expect(replyTexts(calls)).toEqual(['返事'])
    expect(model.doStreamCalls).toHaveLength(1)
  })

  it('eventId が違えば同じ文面でも別のターンとして扱う', async () => {
    const agent = await stubModel('user:U1', textModel('返事'))
    stubLineApi()
    const now = Date.now()

    expect(await agent.startTurn({ text: 'やあ', replyToken: 'a', eventId: 'evt-1', now })).toBe(
      true,
    )
    expect(await agent.startTurn({ text: 'やあ', replyToken: 'b', eventId: 'evt-2', now })).toBe(
      true,
    )
  })

  // 記録は会話ごとの DO に閉じているので、期限を過ぎたものは消して表を小さく保つ。
  it('期限を過ぎた記録は消え、同じ eventId を再び受け付ける', async () => {
    const agent = await stubModel('user:U1', textModel('返事'))
    stubLineApi()
    const now = Date.now()
    const request = { text: 'やあ', replyToken: 'tok', eventId: 'evt-1', now }

    expect(await agent.startTurn(request)).toBe(true)
    const dayLater = now + 24 * 60 * 60 * 1000 + 1
    expect(await agent.startTurn({ ...request, now: dayLater })).toBe(true)
  })
})

describe('LineChatAgent の会話履歴', () => {
  it('2 ターン目のモデル呼び出しに 1 ターン目の履歴が渡る', async () => {
    const { target, model } = await stubModelWithCalls('user:U1', '一回目', '二回目')
    const { calls } = stubLineApi()
    const say = conversation(target, calls)

    await say('ひとつめ')
    await say('ふたつめ')

    expect(model.doStreamCalls).toHaveLength(2)
    const { prompt } = model.doStreamCalls[1]
    expect(prompt.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user'])
    expect(JSON.stringify(prompt)).toContain('ひとつめ')
    expect(JSON.stringify(prompt)).toContain('一回目')
  })

  it('前のターンの thinking はモデルに送り返さない', async () => {
    const model = reasoningModel('考えた内容', '一回目', '二回目')
    const target = await stubModel('user:U1', model)
    const { calls } = stubLineApi()
    const say = conversation(target, calls)

    await say('ひとつめ')
    await say('ふたつめ')

    const { prompt } = model.doStreamCalls[1]
    expect(prompt.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user'])
    expect(JSON.stringify(prompt)).toContain('一回目')
    expect(JSON.stringify(prompt)).not.toContain('考えた内容')
  })

  it('リセットは履歴を捨て、モデルを呼ばずに返信する', async () => {
    const { target, model } = await stubModelWithCalls('user:U1', '一回目', '二回目')
    const { calls } = stubLineApi()
    const say = conversation(target, calls)

    await say('ひとつめ')
    expect(await say('リセット')).toBe('会話履歴をリセットしました。')
    await say('ふたつめ')

    // リセット自体は生成を伴わないので、モデル呼び出しは前後の 2 ターンぶんだけ。
    expect(model.doStreamCalls).toHaveLength(2)
    // リセット後のターンには、リセット前の発言も返答も持ち越さない。
    const { prompt } = model.doStreamCalls[1]
    expect(prompt.map((m) => m.role)).toEqual(['system', 'user'])
    expect(JSON.stringify(prompt)).not.toContain('ひとつめ')
    expect(JSON.stringify(prompt)).not.toContain('一回目')
  })

  it('6 時間以上空いてからの発言では、それまでの履歴を持ち越さない', async () => {
    const { target, model } = await stubModelWithCalls('user:U1', '一回目', '二回目')
    const { calls } = stubLineApi()
    const say = conversation(target, calls)
    const now = Date.now()

    await say('ひとつめ', now)
    await say('ふたつめ', now + 6 * HOUR + 1)

    const { prompt } = model.doStreamCalls[1]
    expect(prompt.map((m) => m.role)).toEqual(['system', 'user'])
    expect(JSON.stringify(prompt)).not.toContain('ひとつめ')
  })

  it('6 時間以内の発言なら履歴を持ち越す', async () => {
    const { target, model } = await stubModelWithCalls('user:U1', '一回目', '二回目')
    const { calls } = stubLineApi()
    const say = conversation(target, calls)
    const now = Date.now()

    await say('ひとつめ', now)
    await say('ふたつめ', now + 6 * HOUR)

    expect(model.doStreamCalls[1].prompt.map((m) => m.role)).toEqual([
      'system',
      'user',
      'assistant',
      'user',
    ])
  })

  // 空き時間は最初の発言からではなく、直前の発言から測る。
  it('こまめに話しかけていれば、合計で 6 時間を超えても履歴を持ち越す', async () => {
    const { target, model } = await stubModelWithCalls('user:U1', '一回目', '二回目', '三回目')
    const { calls } = stubLineApi()
    const say = conversation(target, calls)
    const now = Date.now()

    await say('ひとつめ', now)
    await say('ふたつめ', now + 4 * HOUR)
    await say('みっつめ', now + 8 * HOUR)

    expect(JSON.stringify(model.doStreamCalls[2].prompt)).toContain('ひとつめ')
  })

  // reply token は 1 分で切れるので、それを超える生成は打ち切ってフォールバックに倒す。
  it('モデル呼び出しに中断シグナルを渡す', async () => {
    const { target, model } = await stubModelWithCalls('user:U1', 'はい')
    const { calls } = stubLineApi()

    await conversation(target, calls)('やあ')

    // DO の外からシグナルの状態は読めない（クロス DO の I/O 制限）ので、
    // 渡っていることだけを見る。合成そのものは test/abort.test.ts で検証している。
    expect(model.doStreamCalls[0].abortSignal).toBeDefined()
  })

  it('システムプロンプトを毎回渡し、現在時刻を含める', async () => {
    const { target, model } = await stubModelWithCalls('user:U1', 'はい')
    const { calls } = stubLineApi()

    await conversation(target, calls)('やあ')

    const system = JSON.stringify(model.doStreamCalls[0].prompt[0])
    expect(system).toContain('日本語')
    expect(system).toContain('現在の日時')
  })

  // DO 内の new Date() は alarm 起動直後だと前回のターンの時刻を返すため、
  // Worker から渡された時刻がそのままプロンプトに載ることを確かめる。
  it('システムプロンプトの日時は startTurn で渡された時刻を使う', async () => {
    const { target, model } = await stubModelWithCalls('user:U1', 'はい')
    const { calls } = stubLineApi()

    // 2026-07-18T15:00:00Z は JST では翌日 2026 年 7 月 19 日 0 時。
    await target.startTurn({
      text: 'やあ',
      replyToken: 'tok',
      eventId: 'evt-1',
      now: Date.parse('2026-07-18T15:00:00Z'),
    })
    await runDurableObjectAlarm(target)
    await vi.waitFor(() => expect(replyTexts(calls)).toHaveLength(1))

    expect(JSON.stringify(model.doStreamCalls[0].prompt[0])).toContain('2026年7月19日')
  })

  it('空の返答は次のターンの文脈にテキストを持ち込まない', async () => {
    const empty = await stubModel('user:U1', textModel(''))
    const { calls } = stubLineApi()
    await conversation(empty, calls)('やあ')

    // 空の assistant メッセージ自体は履歴に残るが、中身が空であることを確認する。
    const { target, model } = await stubModelWithCalls('user:U1', 'ふつうの返事')
    await conversation(target, calls)('もう一度')

    const assistants = model.doStreamCalls[0].prompt.filter((m) => m.role === 'assistant')
    expect(assistants.every((m) => m.content.length === 0)).toBe(true)
  })

  it('会話キーが違えば履歴は混ざらない', async () => {
    const { calls } = stubLineApi()
    const { target: user } = await stubModelWithCalls('user:U1', '個人の返事')
    await conversation(user, calls)('個人の発言')

    const { target: group, model: groupModel } = await stubModelWithCalls(
      'group:G1',
      'グループの返事',
    )
    await conversation(group, calls)('グループの発言')

    expect(JSON.stringify(groupModel.doStreamCalls[0].prompt)).not.toContain('個人の発言')
  })
})
