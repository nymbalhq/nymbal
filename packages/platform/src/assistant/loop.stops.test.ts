import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type {
  Caller,
  ChatStopReason,
  Logger,
  ToolDefinition,
  ToolResult,
  ToolSurface,
} from '@nymbalhq/types'
import { scriptedAi } from '../../tests/support/scripted-ai.js'
import { routeSchemas } from '../routes/schemas.js'
import {
  BULK_CHANGE_RULE,
  MASKED_DATA_RULE,
  PERSONAL_DATA_RULE,
  WRITE_RULE,
  runAssistantTurn,
} from './loop.js'

// What the assistant's loop does with a reply the provider declined or cut at its length limit, through the real loop
// with the model and the tool surface scripted, and what its prompt tells the model about writes.
// - AC-4: property, a reply stopped max_tokens or refusal runs none of its calls and ends the turn with its code.
// - AC-5: a reply with calls that stopped end, tool_use or other runs them.
// - AC-8: the write rule sits where the write line was, masked and plain, and says a write may be applied.

const caller: Caller = {
  auth: { userId: 'admin-1', roles: ['admin'] },
  agent: { name: 'nymbal-assistant' },
}

interface LogLine {
  obj: Record<string, unknown>
  msg: string | undefined
}

function recordingLogger(): { logger: Logger; lines: LogLine[] } {
  const lines: LogLine[] = []
  const at = (obj: unknown, msg?: string) =>
    void lines.push({ obj: (obj ?? {}) as Record<string, unknown>, msg })
  const logger: Logger = {
    trace: at,
    debug: at,
    info: at,
    warn: at,
    error: at,
    child: () => logger,
  }
  return { logger, lines }
}

interface Frame {
  event: string
  data: Record<string, unknown>
}

type Deps = Parameters<typeof runAssistantTurn>[0]

/** A tool on the route running `command` (or the GET route at `key`), as the registry would list it for an admin. */
function toolOn(name: string, match: { command: string } | { key: string }): ToolDefinition {
  const key =
    'key' in match
      ? match.key
      : Object.entries(routeSchemas).find(([, entry]) => entry.command === match.command)?.[0]
  if (key === undefined || routeSchemas[key] === undefined) throw new Error(`no route ${name}`)
  const [method, path] = key.split(' ') as [ToolDefinition['route']['method'], string]
  return {
    name,
    title: name.replaceAll('_', '.'),
    description: name,
    inputSchema: { type: 'object', properties: {} },
    scope: 'admin',
    kind: method === 'GET' ? 'read' : 'command',
    route: { method, path, command: routeSchemas[key]?.command ?? null },
  }
}

const READ = toolOn('admin_products_get', { key: 'GET /api/admin/products/:id' })
const WRITE = toolOn('admin_products_update', { command: 'product.update' })
const TOOLS = [READ, WRITE]

/** One call the model makes: its tool, the tag naming it, and whether the surface proposes or applies a write. */
interface Planned {
  tool: ToolDefinition
  tag: string
  proposed: boolean
}

const resultOf = (structured: Record<string, unknown>): ToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(structured) }],
  structuredContent: structured,
})

/** A tool surface answering each call by its tag, keeping every call that reached it, in order. */
function surfaceOf(calls: Planned[]): { tools: ToolSurface; reached: string[] } {
  const byTag = new Map(calls.map((c) => [c.tag, c]))
  const reached: string[] = []
  const tools: ToolSurface = {
    list: () => TOOLS,
    call: async (name, args) => {
      const tag = String((args as Record<string, unknown>)['tag'])
      reached.push(`${name}:${tag}`)
      const planned = byTag.get(tag)
      if (planned === undefined) throw new Error(`no call is tagged ${tag}`)
      if (planned.tool.kind === 'command' && planned.proposed) {
        return resultOf({ status: 'proposed', id: `prop-${tag}`, tool: name })
      }
      return resultOf({ id: tag, done: name })
    },
  }
  return { tools, reached }
}

const proposals: Deps['proposals'] = {
  get: async (id: string) => ({ id }) as unknown as Awaited<ReturnType<Deps['proposals']['get']>>,
}

const callsOf = (reply: Planned[]) =>
  reply.map((c) => ({ name: c.tool.name, args: { tag: c.tag } }))

const isStep = (f: Frame) => f.event === 'tool' || f.event === 'proposal'

/** A reply's calls: reads and writes, each write proposed or applied, tagged `<prefix><n>`. */
const callsArb = (prefix: string, min: number) =>
  fc
    .array(fc.record({ tool: fc.constantFrom(READ, WRITE), proposed: fc.boolean() }), {
      minLength: min,
      maxLength: 3,
    })
    .map((calls) => calls.map((c, i): Planned => ({ ...c, tag: `${prefix}${i}` })))

/** What the turn ends with for each stop reason that leaves a reply unfinished. */
const ENDED = {
  max_tokens: {
    code: 'assistant.answer_cut',
    message: 'The answer was cut off at the length the model may write',
  },
  refusal: {
    code: 'assistant.refused',
    message: 'The AI provider declined to answer this question',
  },
} as const

describe('AC-4: a declined or cut reply ends the turn and runs none of its calls', () => {
  const turn = fc.record({
    earlier: fc
      .integer({ min: 0, max: 3 })
      .chain((n) => fc.tuple(...Array.from({ length: n }, (_, r) => callsArb(`e${r}-`, 1)))),
    text: fc.string({ maxLength: 40 }),
    calls: callsArb('last-', 0),
    stop: fc.constantFrom<keyof typeof ENDED>('max_tokens', 'refusal'),
    atLimit: fc.boolean(),
  })

  it('AC-4: property: for any text and any calls (reads, writes, none), a reply stopped max_tokens or refusal, first or after earlier replies, at the last allowed step or not, runs none of its calls, adds no tool or proposal frame and makes no further model request; the turn ends with its text frame, then one error frame of that reason’s code and no done; the logged outcome is the code; earlier proposals keep their frames', async () => {
    await fc.assert(
      fc.asyncProperty(turn, async ({ earlier, text, calls, stop, atLimit }) => {
        const model = scriptedAi((request) => {
          const reply = earlier[request.index]
          if (reply !== undefined) return { calls: callsOf(reply) }
          if (request.index === earlier.length) {
            return { text, calls: callsOf(calls), stopReason: stop }
          }
          return { text: 'Asked again.' }
        })
        const surface = surfaceOf([...earlier.flat(), ...calls])
        const recorded = recordingLogger()
        const frames: Frame[] = []

        await runAssistantTurn(
          {
            ai: model.ai,
            tools: surface.tools,
            proposals,
            logger: recorded.logger,
            ...(atLimit && { limits: { maxSteps: earlier.length + 1 } }),
          } as Deps,
          {
            caller,
            messages: [{ role: 'user', content: 'Change these and tell me how it went.' }],
          },
          (frame) => void frames.push(frame as unknown as Frame),
        )

        const ran = earlier.flat()
        expect(model.requests.length).toBe(earlier.length + 1)
        expect(surface.reached).toEqual(ran.map((c) => `${c.tool.name}:${c.tag}`))
        expect(frames.filter(isStep).length).toBe(ran.length)
        expect(frames.filter((f) => f.event === 'proposal').map((f) => f.data['id'])).toEqual(
          ran.filter((c) => c.tool.kind === 'command' && c.proposed).map((c) => `prop-${c.tag}`),
        )
        const ending = [
          ...(text === '' ? [] : [{ event: 'text', data: { delta: text } }]),
          { event: 'error', data: ENDED[stop] },
        ]
        expect(frames.slice(frames.length - ending.length)).toEqual(ending)
        expect(frames.filter((f) => !isStep(f) && f.event !== 'record')).toEqual(ending)
        expect(
          recorded.lines
            .filter((l) => l.msg === 'assistant turn ended')
            .map((l) => l.obj['outcome']),
        ).toEqual([ENDED[stop].code])
      }),
      { numRuns: 150 },
    )
  })
})

describe('AC-5: a reply with calls that stopped any other way runs them', () => {
  it('AC-5: property: for any calls, a reply that stopped end, tool_use or other has every call reach the surface, its proposals shown, and the turn goes on to the next reply and ends done', async () => {
    await fc.assert(
      fc.asyncProperty(
        callsArb('c', 1),
        fc.constantFrom<ChatStopReason>('end', 'tool_use', 'other'),
        async (calls, stop) => {
          const model = scriptedAi((request) =>
            request.index === 0
              ? { calls: callsOf(calls), stopReason: stop }
              : { text: 'All done.' },
          )
          const surface = surfaceOf(calls)
          const frames: Frame[] = []

          await runAssistantTurn(
            {
              ai: model.ai,
              tools: surface.tools,
              proposals,
              logger: recordingLogger().logger,
            } as Deps,
            { caller, messages: [{ role: 'user', content: 'Make these changes.' }] },
            (frame) => void frames.push(frame as unknown as Frame),
          )

          const proposed = calls
            .filter((c) => c.tool.kind === 'command' && c.proposed)
            .map((c) => `prop-${c.tag}`)
          expect(surface.reached).toEqual(calls.map((c) => `${c.tool.name}:${c.tag}`))
          expect(model.requests.length).toBe(2)
          expect(frames.filter(isStep).length).toBe(calls.length)
          expect(frames.at(-1)).toEqual({
            event: 'done',
            data: { text: 'All done.', steps: 2, proposals: proposed },
          })
        },
      ),
      { numRuns: 60 },
    )
  })
})

describe('AC-8: the prompt says a proposed write waits and any other write was applied', () => {
  const DEFAULT_MASK = ['email', 'phone', 'address', 'postcode'] as const

  async function promptLines(store: Deps['store'], masked: boolean): Promise<string[]> {
    const model = scriptedAi(() => ({ text: 'Noted.' }))
    await runAssistantTurn(
      {
        ai: model.ai,
        tools: surfaceOf([]).tools,
        proposals,
        logger: recordingLogger().logger,
        mask: masked ? [...DEFAULT_MASK] : [],
        ...(store !== undefined && { store }),
      } as Deps,
      { caller, messages: [{ role: 'user', content: 'Hello.' }] },
      () => undefined,
    )
    return model.requests[0]!.system.split('\n')
  }

  it('AC-8: masked and plain, with and without a store, the prompt holds WRITE_RULE once as a whole line between the personal-data rule (or the masked rule) and the bulk rule; the rule names the inbox and applied writes, and no line says a write becomes a proposal', async () => {
    expect(WRITE_RULE.toLowerCase()).toContain('inbox')
    expect(WRITE_RULE.toLowerCase()).toContain('applied')
    for (const store of [
      undefined,
      { name: 'Golden Goods', currency: 'GBP', timezone: 'Europe/London' },
    ]) {
      for (const masked of [false, true]) {
        const label = JSON.stringify({ store, masked })
        const lines = await promptLines(store, masked)
        const at = lines.indexOf(WRITE_RULE)

        expect(lines.filter((line) => line === WRITE_RULE).length, label).toBe(1)
        expect(at, label).toBe(lines.indexOf(masked ? MASKED_DATA_RULE : PERSONAL_DATA_RULE) + 1)
        expect(at, label).toBe(lines.indexOf(BULK_CHANGE_RULE) - 1)
        expect(
          lines.filter((line) => /\bbecomes a proposal\b/i.test(line)),
          label,
        ).toEqual([])
      }
    }
  })
})
