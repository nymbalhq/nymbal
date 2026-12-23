import { randomUUID } from 'node:crypto'
import fc from 'fast-check'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { adapterContext, runAiContract, type AiFailureMode } from '@nymbalhq/contract-tests'
import type { AiAdapter, Logger } from '@nymbalhq/types'
import { createAdapter } from '../../packages/adapters/ai/anthropic/src/index.js'
import { DEFAULT_BASE_URL } from '../../packages/adapters/ai/anthropic/src/anthropic-adapter.js'
import { EVAL_STAMP_MODEL } from '../../packages/platform/src/assistant/stamp.js'
import {
  contentText,
  LOOKUP_PRICE,
  MIN_CACHED_WORDS,
  refusedUrl,
  settledCode,
  startAiStandIn,
  toolAware,
  type AiStandIn,
  type ScriptReply,
  type ToolAwareEvent,
  type ToolAwareResult,
} from '../support/ai-stand-in.js'

// The ai contract for `anthropic` against the Anthropic stand-in (tests/support/ai-stand-in.ts): the eval set, refused
// input, complete() as chat(), and every provider failure with a key from the config block. Beside it, what only the
// recorded request shows: the turns and their roles in order, the system prompt in the top-level `system` field,
// max_tokens, each wire stop reason mapped, tools and their calls and results in Anthropic's blocks, and a stream
// request that is the same request with `stream: true`.

const KEY = `sk-ant-stand-in-${randomUUID()}`

let standIn: AiStandIn
beforeAll(async () => {
  standIn = await startAiStandIn('anthropic')
})
afterAll(async () => {
  await standIn.close()
})

async function build(config: Record<string, unknown>, logger?: Logger): Promise<AiAdapter> {
  const ctx = adapterContext('ai', config)
  const adapter = createAdapter(logger === undefined ? ctx : { ...ctx, logger })
  await adapter.initialize(config)
  return adapter
}

runAiContract('anthropic (stand-in)', () => build({ apiKey: KEY, baseUrl: standIn.url }), {
  requests: () => standIn.requests.length,
  requires: ['tools', 'stream'],
  failing: async (mode: AiFailureMode, key: string, logger: Logger) => {
    if (mode === 'unreachable') {
      const adapter = await build({ apiKey: key, baseUrl: await refusedUrl() }, logger)
      return {
        adapter,
        requests: () => 0,
        close: async () => undefined,
        sent: () => [],
        closed: () => 0,
      }
    }
    const failing = await startAiStandIn('anthropic', mode)
    const adapter = await build(
      {
        apiKey: key,
        baseUrl: failing.url,
        ...((mode === 'hang' || mode === 'stream-stall') && { timeoutMs: 300 }),
      },
      logger,
    )
    return {
      adapter,
      requests: () => failing.requests.length,
      close: () => failing.close(),
      sent: () => failing.answers.at(-1)?.deltas ?? [],
      closed: () => failing.requests.filter((r) => r.closedEarly).length,
    }
  },
})

describe('the Anthropic wire', () => {
  let wire: AiStandIn
  let adapter: AiAdapter
  beforeAll(async () => {
    wire = await startAiStandIn('anthropic')
    adapter = await build({ apiKey: KEY, baseUrl: wire.url })
  })
  afterAll(async () => {
    await wire.close()
  })
  beforeEach(() => {
    wire.mode = 'model'
    wire.reset()
  })

  const lastBody = () => wire.requests.at(-1)?.body as Record<string, unknown>
  const turnsOf = (body: Record<string, unknown>) =>
    (body['messages'] as Array<{ role: string; content: unknown }>).map((m) => ({
      role: m.role,
      content: contentText(m.content),
    }))

  it('AC-1: a three-turn conversation reaches /v1/messages whole, in order, with roles user, assistant, user, and the answer recalls the code word', async () => {
    const conversation = [
      { role: 'user', content: 'The code word is saffron512.' },
      { role: 'assistant', content: 'Noted.' },
      { role: 'user', content: 'What is the code word? Reply with the word only.' },
    ] as const

    const result = await adapter.chat(conversation)

    expect(wire.requests.map((r) => [r.method, r.path])).toEqual([['POST', '/v1/messages']])
    expect(wire.requests[0]!.credential).toBe(KEY)
    expect(wire.requests[0]!.headers['anthropic-version']).toBe('2023-06-01')
    expect(turnsOf(lastBody())).toEqual(conversation.map((t) => ({ ...t })))
    expect(result.text).toBe(wire.answers.at(-1)!.text)
    expect(result.text).toContain('saffron512')
  })

  it('AC-2: system goes to the top-level system field, no turn carries the system role, and the answer obeys it', async () => {
    const system = 'Answer only in upper case.'

    const result = await adapter.chat([{ role: 'user', content: 'Say hello.' }], { system })

    const body = lastBody()
    expect(contentText(body['system'])).toBe(system)
    expect(turnsOf(body)).toEqual([{ role: 'user', content: 'Say hello.' }])
    expect(result.text).toBe(result.text.toUpperCase())
    expect(result.text).toBe(wire.answers.at(-1)!.text)
  })

  it('AC-3: maxTokens reaches max_tokens (1024 when unset), and usage, model and text are what the provider reported', async () => {
    const unset = await adapter.chat([
      { role: 'user', content: 'Reply with exactly the word PONG.' },
    ])
    const unsetBody = lastBody()
    const unsetAnswer = wire.answers.at(-1)!
    const one = await adapter.chat([{ role: 'user', content: 'Count from 1 to 100.' }], {
      maxTokens: 1,
    })
    const oneBody = lastBody()
    const oneAnswer = wire.answers.at(-1)!

    expect([unsetBody['max_tokens'], oneBody['max_tokens']]).toEqual([1024, 1])
    for (const [result, answer] of [
      [unset, unsetAnswer],
      [one, oneAnswer],
    ] as const) {
      expect(result.usage).toEqual({
        inputTokens: answer.inputWords,
        outputTokens: answer.outputWords,
        cacheReadTokens: answer.cacheReadWords,
        cacheWriteTokens: answer.cacheWrittenWords,
      })
      expect(result.model).toBe(answer.model)
      expect(result.text).toBe(answer.text)
    }
    expect([unset.stopReason, one.stopReason]).toEqual(['end', 'max_tokens'])
    expect(oneAnswer.stop).toBe('max_tokens')
    expect(unsetAnswer.stop).toBe('end_turn')
  })

  it('a config with no model sends the model the assistant eval stamp scores: a change of the default needs a new stamp', async () => {
    await adapter.chat([{ role: 'user', content: 'Reply with exactly the word ok' }])

    expect(lastBody()['model']).toBe(EVAL_STAMP_MODEL)
  })

  it('AC-2: each wire stop reason maps to end, max_tokens, tool_use, refusal or other, never passed through raw', async () => {
    const table = [
      ['end_turn', 'end'],
      ['stop_sequence', 'end'],
      ['max_tokens', 'max_tokens'],
      ['refusal', 'refusal'],
      ['pause_turn', 'other'],
      ['tool_use', 'tool_use'],
    ] as const
    const mapped: string[] = []
    for (const [stop] of table) {
      wire.mode = `stop:${stop}`
      const result = await adapter.chat([{ role: 'user', content: 'Say hello.' }])
      mapped.push(result.stopReason)
    }
    expect(mapped).toEqual(table.map(([, expected]) => expected))
  })

  const ASK = 'What does SKU A-17 cost? Use the lookup_price tool.'
  const RESULT = 'A-17 costs 42.50 EUR.'
  type Block = Record<string, unknown>
  const messagesOf = (body: Record<string, unknown>) =>
    body['messages'] as Array<{ role: string; content: unknown }>
  const resultsOf = (content: unknown) =>
    (content as Block[]).map((b) => ({
      type: b['type'],
      tool_use_id: b['tool_use_id'],
      text: contentText(b['content']),
      is_error: b['is_error'] ?? false,
    }))

  it('AC-1: the tool goes out as tools[].input_schema, its call comes back with the id the provider gave, and sending it back makes a tool_use block with that id and a user turn of one tool_result with that tool_use_id', async () => {
    const chat = toolAware(adapter)
    const first = await chat.chat([{ role: 'user', content: ASK }], { tools: [LOOKUP_PRICE] })
    const firstBody = lastBody()
    const given = wire.answers.at(-1)!.toolCalls
    const id = first.toolCalls?.[0]?.id

    expect(firstBody['tools']).toEqual([
      {
        name: LOOKUP_PRICE.name,
        description: LOOKUP_PRICE.description,
        input_schema: LOOKUP_PRICE.inputSchema,
        cache_control: { type: 'ephemeral' },
      },
    ])
    expect(first.toolCalls).toEqual(given)

    const second = await chat.chat(
      [
        { role: 'user', content: ASK },
        { role: 'assistant', content: first.text, toolCalls: first.toolCalls },
        { role: 'tool', toolCallId: id, content: RESULT },
      ],
      { tools: [LOOKUP_PRICE] },
    )
    const messages = messagesOf(lastBody())

    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user'])
    expect(messages[1]!.content).toEqual([
      { type: 'tool_use', id: given[0]!.id, name: 'lookup_price', input: { sku: 'A-17' } },
    ])
    expect(resultsOf(messages[2]!.content)).toEqual([
      { type: 'tool_result', tool_use_id: given[0]!.id, text: RESULT, is_error: false },
    ])
    expect(second.text).toBe(wire.answers.at(-1)!.text)
    expect(second.text).toContain('42.50')
  })

  it('AC-2: an assistant turn with text and two calls sends a text block before its tool_use blocks, and the two tool turns after it go as one user turn of tool_result blocks in order, is_error true only on the one marked isError', async () => {
    const calls = [
      { id: 'toolu_first', name: 'lookup_price', args: { sku: 'A-17' } },
      { id: 'toolu_second', name: 'lookup_price', args: { sku: 'B-2' } },
    ]

    const result = await toolAware(adapter).chat(
      [
        { role: 'user', content: 'Compare SKU A-17 and SKU B-2.' },
        { role: 'assistant', content: 'Let me check both.', toolCalls: calls },
        { role: 'tool', toolCallId: 'toolu_first', content: RESULT },
        {
          role: 'tool',
          toolCallId: 'toolu_second',
          content: 'No product has SKU B-2.',
          isError: true,
        },
      ],
      { tools: [LOOKUP_PRICE] },
    )
    const messages = messagesOf(lastBody())

    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user'])
    expect(messages[1]!.content).toEqual([
      { type: 'text', text: 'Let me check both.' },
      ...calls.map((c) => ({ type: 'tool_use', id: c.id, name: c.name, input: c.args })),
    ])
    expect(resultsOf(messages[2]!.content)).toEqual([
      { type: 'tool_result', tool_use_id: 'toolu_first', text: RESULT, is_error: false },
      {
        type: 'tool_result',
        tool_use_id: 'toolu_second',
        text: 'No product has SKU B-2.',
        is_error: true,
      },
    ])
    expect(result.text).toBe(wire.answers.at(-1)!.text)
  })

  it("AC-2: a reply of one tool_use block answers text '', stopReason tool_use and the provider's call; a text reply answers no calls; a reply with neither is unexpected_response", async () => {
    const chat = toolAware(adapter)
    const toolOnly = await chat.chat([{ role: 'user', content: ASK }], { tools: [LOOKUP_PRICE] })
    const sent = wire.answers.at(-1)!
    const plain = await chat.chat([{ role: 'user', content: 'Say hello.' }], {
      tools: [LOOKUP_PRICE],
    })
    wire.mode = 'no-text'
    const empty = await settledCode(
      chat.chat([{ role: 'user', content: ASK }], { tools: [LOOKUP_PRICE] }),
    )

    expect([sent.text, sent.toolCalls.length]).toEqual(['', 1])
    expect({
      text: toolOnly.text,
      stopReason: toolOnly.stopReason,
      toolCalls: toolOnly.toolCalls,
    }).toEqual({ text: '', stopReason: 'tool_use', toolCalls: sent.toolCalls })
    expect({ text: plain.text, toolCalls: plain.toolCalls }).toEqual({
      text: wire.answers[1]!.text,
      toolCalls: [],
    })
    expect(empty).toBe('adapter.unexpected_response')
  })

  it('AC-2: a tool_use whose input is not a JSON object (an array, a string, null, a cut JSON text) rejects adapter.unexpected_response', async () => {
    const variants = ['array', 'string', 'null', 'not-json'] as const
    const codes: unknown[] = []
    for (const variant of variants) {
      wire.mode = `bad-tool-args:${variant}`
      codes.push(
        await settledCode(
          toolAware(adapter).chat([{ role: 'user', content: ASK }], { tools: [LOOKUP_PRICE] }),
        ),
      )
    }

    expect(codes).toEqual(variants.map(() => 'adapter.unexpected_response'))
    expect(wire.requests).toHaveLength(variants.length)
  })

  it('AC-5: chatStream() sends the request chat() sends for the same conversation, with stream: true added', async () => {
    const conversation = [{ role: 'user', content: 'Say hello.' }]
    const opts = { system: 'Answer only in upper case.', maxTokens: 64, tools: [LOOKUP_PRICE] }
    const stream = toolAware(adapter).chatStream
    const events: ToolAwareEvent[] = []
    expect(typeof stream, 'the adapter has no chatStream()').toBe('function')

    for await (const event of stream!.call(adapter, conversation, opts)) events.push(event)
    const streamed = lastBody()
    await toolAware(adapter).chat(conversation, opts)
    const plain = lastBody()

    expect(streamed['stream']).toBe(true)
    expect(plain['stream'] ?? false).toBe(false)
    expect(wire.requests.map((r) => r.headers['anthropic-version'])).toEqual([
      '2023-06-01',
      '2023-06-01',
    ])
    expect({ ...streamed, stream: undefined }).toEqual({ ...plain, stream: undefined })
    expect(events.at(-1)?.type).toBe('done')
  })

  /** One request through chat() or chatStream(); its result. */
  async function ask(
    streamed: boolean,
    messages: unknown[],
    opts: Record<string, unknown>,
  ): Promise<ToolAwareResult> {
    const chat = toolAware(adapter)
    if (!streamed) return chat.chat(messages, opts)
    let done: ToolAwareResult | undefined
    for await (const event of chat.chatStream!.call(adapter, messages, opts)) {
      if (event.type === 'done') done = event.result
    }
    return done!
  }

  /** One tool loop, a call then its answer, each step through chat() or chatStream(); each step's result. */
  async function toolLoop(streamed: boolean): Promise<ToolAwareResult[]> {
    const opts = { system: 'Answer briefly.', tools: [LOOKUP_PRICE] }
    const first = await ask(streamed, [{ role: 'user', content: ASK }], opts)
    const second = await ask(
      streamed,
      [
        { role: 'user', content: ASK },
        { role: 'assistant', content: first.text, toolCalls: first.toolCalls },
        { role: 'tool', toolCallId: first.toolCalls![0]!.id, content: RESULT },
      ],
      opts,
    )
    return [first, second]
  }

  it("every request asks for Anthropic's automatic prompt caching with the default lifetime, and a tool loop's next request repeats the tools, system and turns before it byte for byte, so it reads them from the cache", async () => {
    await toolLoop(false)
    const [first, second] = wire.requests.map((r) => r.body as Record<string, unknown>)
    const prefix = (body: Record<string, unknown>, turns: number) =>
      JSON.stringify([body['tools'], body['system'], messagesOf(body).slice(0, turns)])

    expect([first!['cache_control'], second!['cache_control']]).toEqual([
      { type: 'ephemeral' },
      { type: 'ephemeral' },
    ])
    expect(prefix(second!, messagesOf(first!).length)).toBe(
      prefix(first!, messagesOf(first!).length),
    )
    expect(wire.answers.map((a) => a.cacheReadWords)).toEqual([0, wire.answers[0]!.inputWords])
    expect(wire.answers[0]!.inputWords).toBeGreaterThan(0)
  })

  it('usage counts every input token, read from the cache, written to it or neither, and reports the cache reads and writes apart, in chat() and in chatStream() alike', async () => {
    for (const streamed of [false, true]) {
      wire.reset()
      const results = await toolLoop(streamed)
      // Under the minimum cacheable length: all of it is plain input_tokens.
      results.push(await ask(streamed, [{ role: 'user', content: 'Say hello.' }], {}))
      const answers = wire.answers

      expect(answers.map((a) => [a.cacheReadWords > 0, a.cacheWrittenWords > 0])).toEqual([
        [false, true],
        [true, true],
        [false, false],
      ])
      expect(answers[0]!.inputWords).toBeGreaterThanOrEqual(MIN_CACHED_WORDS)
      expect(answers[2]!.inputWords).toBeGreaterThan(0)
      expect(answers[2]!.inputWords).toBeLessThan(MIN_CACHED_WORDS)
      expect(results.map((r) => r.usage)).toEqual(
        answers.map((a) => ({
          inputTokens: a.inputWords,
          outputTokens: a.outputWords,
          cacheReadTokens: a.cacheReadWords,
          cacheWriteTokens: a.cacheWrittenWords,
        })),
      )
    }
  })

  const LOOKUP_STOCK = {
    name: 'lookup_stock',
    description: 'How many units of one product are in stock, by its SKU.',
    inputSchema: {
      type: 'object',
      properties: { sku: { type: 'string', description: 'The product SKU, e.g. B-4.' } },
      required: ['sku'],
      additionalProperties: false,
    },
  } as const
  const TOOLS = [LOOKUP_PRICE, LOOKUP_STOCK]
  const ON_ORDERS = 'You are the assistant of a shop. The admin is on the orders page.'
  const ON_PRODUCTS = 'You are the assistant of a shop. The admin is on the products page.'
  const wordCount = (text: string) => text.split(/\s+/).filter((w) => w !== '').length

  it('the tools and system prompt, shared by every conversation, are read from the cache by the first request of a later conversation: all of them under the same system prompt, the tools alone under another', async () => {
    const asks = [
      [ON_ORDERS, 'How many orders are pending?'],
      [ON_ORDERS, 'Which order is the newest?'],
      [ON_PRODUCTS, 'Which product sells best?'],
    ] as const

    for (const [system, question] of asks) {
      await ask(false, [{ role: 'user', content: question }], { system, tools: TOOLS })
    }

    const [first, sameSystem, otherSystem] = wire.answers
    expect(first!.cacheReadWords).toBe(0)
    expect(sameSystem!.cacheReadWords).toBe(sameSystem!.inputWords - wordCount(asks[1][1]))
    expect(otherSystem!.cacheReadWords).toBe(
      otherSystem!.inputWords - wordCount(ON_PRODUCTS) - wordCount(asks[2][1]),
    )
    expect(otherSystem!.cacheReadWords).toBeGreaterThanOrEqual(MIN_CACHED_WORDS)
  })

  it('a request with tools marks the last tool and the system prompt for the cache beside the top-level marker, and nothing else; one without tools is sent as before, the system prompt a plain string', async () => {
    await ask(false, [{ role: 'user', content: ASK }], { system: ON_ORDERS, tools: TOOLS })
    const withTools = lastBody()
    await ask(false, [{ role: 'user', content: 'Say hello.' }], { system: ON_ORDERS })
    const without = lastBody()
    const marked = (blocks: unknown) => (blocks as Block[]).map((b) => b['cache_control'] ?? null)
    const messageMarkers = (body: Record<string, unknown>) =>
      messagesOf(body).flatMap((m) => (Array.isArray(m.content) ? marked(m.content) : [null]))

    expect(marked(withTools['tools'])).toEqual([null, { type: 'ephemeral' }])
    expect(withTools['system']).toEqual([
      { type: 'text', text: ON_ORDERS, cache_control: { type: 'ephemeral' } },
    ])
    expect(messageMarkers(withTools)).toEqual([null])
    expect(withTools['cache_control']).toEqual({ type: 'ephemeral' })
    expect(without['tools']).toBeUndefined()
    expect(without['system']).toBe(ON_ORDERS)
    expect(messageMarkers(without)).toEqual([null])
    expect(without['cache_control']).toEqual({ type: 'ephemeral' })
    expect(wire.answers).toHaveLength(2)
  })
})

describe('a reply Anthropic declined or cut', () => {
  const ASK = 'What do SKU A-17 and SKU B-2 cost?'
  /** Arguments the model stopped inside: not a whole JSON object. */
  const HALF = '{"sku": "B-'
  const WHOLE = { name: 'lookup_price', args: { sku: 'A-17' } }

  let wire: AiStandIn
  let adapter: AiAdapter
  beforeAll(async () => {
    wire = await startAiStandIn('anthropic', 'script')
    adapter = await build({ apiKey: KEY, baseUrl: wire.url })
  })
  afterAll(async () => {
    await wire.close()
  })
  beforeEach(() => {
    wire.reset()
  })

  interface Outcome {
    /** The code it rejected with, or `resolved`. */
    code: unknown
    result: ToolAwareResult | undefined
    events: ToolAwareEvent[]
  }

  /** One request answered `reply`, through chat() or chatStream(). */
  async function answered(streamed: boolean, reply: ScriptReply): Promise<Outcome> {
    wire.script = () => reply
    const chat = toolAware(adapter)
    const messages = [{ role: 'user', content: ASK }]
    const opts = { tools: [LOOKUP_PRICE] }
    const events: ToolAwareEvent[] = []
    try {
      if (!streamed) return { code: 'resolved', result: await chat.chat(messages, opts), events }
      let result: ToolAwareResult | undefined
      for await (const event of chat.chatStream!.call(adapter, messages, opts)) {
        events.push(event)
        if (event.type === 'done') result = event.result
      }
      return { code: 'resolved', result, events }
    } catch (error) {
      return { code: (error as { code?: unknown } | null)?.code, result: undefined, events }
    }
  }

  const reported = (o: Outcome) => ({
    code: o.code,
    stopReason: o.result?.stopReason,
    text: o.result?.text,
    toolCalls: o.result?.toolCalls,
  })

  it('AC-1: by chat() and chatStream(), a declined reply resolves with stopReason refusal and what it held, text, a whole call, both or nothing; an empty reply that ended still rejects adapter.unexpected_response', async () => {
    const held: ScriptReply[] = [
      { text: 'I can help with part of that.' },
      { toolCalls: [WHOLE] },
      { text: 'Let me look.', toolCalls: [WHOLE] },
      {},
    ]
    for (const streamed of [false, true]) {
      for (const reply of held) {
        const outcome = await answered(streamed, { ...reply, stop: 'refusal' })
        const sent = wire.answers.at(-1)!

        expect(reported(outcome), JSON.stringify({ streamed, reply })).toEqual({
          code: 'resolved',
          stopReason: 'refusal',
          text: sent.text,
          toolCalls: sent.toolCalls,
        })
      }
      const ended = await answered(streamed, { stop: 'end_turn' })
      expect(ended.code, `streamed ${streamed}`).toBe('adapter.unexpected_response')
    }
    expect(wire.answers.map((a) => a.stop)).toEqual([
      ...held.map(() => 'refusal'),
      'end_turn',
      ...held.map(() => 'refusal'),
      'end_turn',
    ])
  })

  it('AC-2: by chatStream(), a reply cut or declined inside a call resolves with its stop reason, its text and its whole calls, without the half call and with no tool_call event for it, also when the half call is all it held; the same arguments under tool_use or end_turn still reject', async () => {
    const expectedStop = { max_tokens: 'max_tokens', refusal: 'refusal' } as const
    for (const stop of ['max_tokens', 'refusal'] as const) {
      for (const reply of [
        { text: 'Let me look both up.', toolCalls: [WHOLE] },
        {},
      ] satisfies ScriptReply[]) {
        const outcome = await answered(true, {
          ...reply,
          stop,
          halfCall: { name: 'lookup_price', json: HALF },
        })
        const sent = wire.answers.at(-1)!
        const label = JSON.stringify({ stop, reply })

        expect(sent.halfCall?.json, label).toBe(HALF)
        expect(reported(outcome), label).toEqual({
          code: 'resolved',
          stopReason: expectedStop[stop],
          text: sent.text,
          toolCalls: sent.toolCalls,
        })
        const announced = outcome.events.flatMap((e) => (e.type === 'tool_call' ? [e.call.id] : []))
        expect(announced.includes(sent.halfCall!.id), label).toBe(false)
        expect(
          announced.filter((id) => !sent.toolCalls.some((c) => c.id === id)),
          label,
        ).toEqual([])
      }
    }
    for (const stop of ['tool_use', 'end_turn']) {
      const outcome = await answered(true, {
        text: 'Let me look both up.',
        toolCalls: [WHOLE],
        stop,
        halfCall: { name: 'lookup_price', json: HALF },
      })
      expect(outcome.code, stop).toBe('adapter.unexpected_response')
    }
  })

  it('AC-3: complete() on a declined reply with no text rejects adapter.unexpected_response, never answering an empty text', async () => {
    wire.script = () => ({ stop: 'refusal' })

    const code = await settledCode(adapter.complete('Describe the brass lamp.'))

    expect(code).toBe('adapter.unexpected_response')
    expect(wire.answers.map((a) => [a.stop, a.text])).toEqual([['refusal', '']])
  })
})

describe('AC-11: the adapter says where its requests go', () => {
  it("AC-11: property: endpoint is the baseUrl the block gives, Anthropic's DEFAULT_BASE_URL when it gives none or an empty one, and never holds the key", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.webUrl({ withQueryParameters: false, withFragments: false }),
          fc.constantFrom(undefined, ''),
        ),
        fc.stringMatching(/^[A-Za-z0-9_-]{24,48}$/),
        async (baseUrl, secret) => {
          const key = `sk-${secret}`
          const adapter = await build({ apiKey: key, ...(baseUrl !== undefined && { baseUrl }) })

          expect(adapter.endpoint).toBe(
            baseUrl === undefined || baseUrl === '' ? DEFAULT_BASE_URL : baseUrl,
          )
          expect(String(adapter.endpoint).includes(key)).toBe(false)
        },
      ),
      { numRuns: 50 },
    )
  })
})
