import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  scriptViewOf,
  startAiStandIn,
  type AiStandIn,
  type ScriptView,
} from '../../../../tests/support/ai-stand-in.js'
import { cliEnv, migratedSqlite, runCli, type CliRun } from '../../../../tests/support/doctor.js'
import {
  caseOf,
  guidanceScript,
  markersOf,
  type GuidanceCaseLike,
} from '../../../../tests/support/guidance-eval-script.js'
import { project, workspace } from '../../../../tests/support/project.js'
import { GUIDANCE_CASES } from '../../../platform/src/night-shift/guidance-eval.js'
import { settingsConfigInput } from '../../../platform/tests/support/settings.js'
import { runInProcess } from './fixtures/in-process.js'

// `nymbal eval night-shift` in a store project whose `ai` block points at an Anthropic stand-in in `script` mode
// (tests/support/guidance-eval-script.ts): a good model reads the tool that holds each case's cause and quotes the
// fact from what it read. The full run spawns the built CLI (`pnpm build` first), the others run in this process
// (fixtures/in-process.ts). No live provider is ever called here.

const SUMMARY = /^night-shift eval: (\d+)\/(\d+) passed \(threshold (\d+)\)$/m
const TOKENS =
  /^tokens: (\d+) in \((\d+) uncached, (\d+) cache write, (\d+) cache read\), (\d+) out$/m
const RUN_TOKENS =
  /^tokens run (\d+)\/(\d+): (\d+) in \((\d+) uncached, (\d+) cache write, (\d+) cache read\), (\d+) out$/gm
const TALLY = /^tally (\S+) (\d+)\/(\d+)$/gm
const VERDICT = /^(PASS|FAIL) (\S+)(?: |:|$)/

const CASES = GUIDANCE_CASES as readonly GuidanceCaseLike[]
const good = guidanceScript(CASES)

let anthropic: AiStandIn
const dirs: string[] = []

beforeAll(async () => {
  anthropic = await startAiStandIn('anthropic', 'script', good)
})

afterAll(async () => {
  await anthropic?.close()
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

interface Project {
  dir: string
  db: string
}

async function storeProject(
  ai: Record<string, unknown>,
  extra: { nightShift?: Record<string, unknown>; tail?: string } = {},
): Promise<Project> {
  const dir = project(workspace('@nymbalhq/ai-anthropic'), { prefix: 'nymbal-eval-night-shift-' })
  dirs.push(dir)
  const input = {
    ...settingsConfigInput('sqlite', { ai }),
    ...(extra.nightShift !== undefined && { nightShift: extra.nightShift }),
  }
  writeFileSync(
    join(dir, 'nymbal.config.ts'),
    `${extra.tail ?? ''}\nexport default ${JSON.stringify(input, null, 2)}\n`,
  )
  const db = join(dir, 'nymbal.db')
  await migratedSqlite(db)
  return { dir, db }
}

const keyed = () => ({
  provider: 'anthropic',
  config: { baseUrl: anthropic.url, apiKey: `sk-ant-eval-${randomBytes(12).toString('hex')}` },
})

/** A custom ai adapter that cannot call tools, noting in `marker` every request it is sent. */
const toolless = (marker: string) => `import { appendFileSync } from 'node:fs'
const called = (what) => appendFileSync(${JSON.stringify(marker)}, what + '\\n')
const result = { text: 'Noted.', stopReason: 'end', usage: { inputTokens: 1, outputTokens: 1 }, model: 'toolless', toolCalls: [] }
export const adapters = {
  ai: {
    kind: 'ai',
    providerName: 'toolless-stand-in',
    capabilities: () => ['complete', 'chat'],
    producesEvents: [],
    consumesEvents: [],
    async initialize() {},
    async healthCheck() { return { status: 'healthy' } },
    async embed() { called('embed'); throw new Error('not used') },
    async complete() { called('complete'); return result },
    async chat() { called('chat'); return result },
  },
}
`

function evalNightShift(
  p: Project,
  args: string[] = [],
  how: 'in-process' | 'spawned' = 'in-process',
): Promise<CliRun> {
  const env = cliEnv({
    NYMBAL_SQLITE_PATH: p.db,
    ANTHROPIC_API_KEY: undefined,
    OPENAI_API_KEY: undefined,
  })
  return how === 'spawned'
    ? runCli(['eval', 'night-shift', ...args], { cwd: p.dir, env, timeoutMs: 180_000 })
    : runInProcess(['eval', 'night-shift', ...args], { cwd: p.dir, env })
}

const verdicts = (out: string, verdict: 'PASS' | 'FAIL') =>
  out
    .split('\n')
    .map((line) => VERDICT.exec(line))
    .filter((m): m is RegExpExecArray => m !== null && m[1] === verdict)
    .map((m) => m[2]!)
const failLine = (out: string, id: string) =>
  out.split('\n').find((line) => line.startsWith(`FAIL ${id} `)) ?? ''
const summaryOf = (out: string) => {
  const m = SUMMARY.exec(out)
  return m === null ? null : { passed: Number(m[1]), total: Number(m[2]), threshold: Number(m[3]) }
}
const tokensOf = (out: string) => {
  const m = TOKENS.exec(out)
  return m === null ? null : { input: Number(m[1]), output: Number(m[5]) }
}
const standInTokens = () => ({
  input: anthropic.answers.reduce((n, a) => n + a.inputWords, 0),
  output: anthropic.answers.reduce((n, a) => n + a.outputWords, 0),
})
const views = (): ScriptView[] =>
  anthropic.requests.map((r, i) => scriptViewOf(anthropic.wire, r.body, i))
const casesAsked = () => [...new Set(views().map((v) => caseOf(v, CASES)?.id ?? null))]
const allIds = () => CASES.map((c) => c.id).sort()

describe('AC-2: nymbal eval night-shift against the stand-in scripted well', () => {
  it('AC-2: a good answer per case (the cause read, the fact quoted from it) prints six PASS lines, "night-shift eval: 6/6 passed (threshold 6)" and the tokens the provider reported over the six stores, and exits 0', async () => {
    const p = await storeProject(keyed())
    anthropic.script = good
    anthropic.reset()

    const run = await evalNightShift(p, [], 'spawned')

    expect(run.code, run.out).toBe(0)
    expect(verdicts(run.out, 'PASS').sort()).toEqual(allIds())
    expect(summaryOf(run.out)).toEqual({
      passed: CASES.length,
      total: CASES.length,
      threshold: CASES.length,
    })
    expect(CASES.length).toBe(6)
    expect(casesAsked().sort()).toEqual(allIds())
    expect(tokensOf(run.out)).toEqual(standInTokens())
  }, 240_000)

  it('AC-2: the same answer with the read call removed fails term-match, its fact being in no tool result the turn read, and exits 1', async () => {
    const p = await storeProject(keyed())
    anthropic.script = guidanceScript(CASES, { read: false })
    anthropic.reset()

    const run = await evalNightShift(p, ['--only', 'term-match'])
    anthropic.script = good

    expect(run.code, run.out).toBe(1)
    expect(anthropic.answers.map((a) => [/merino crew sock/i.test(a.text), a.toolCalls])).toEqual([
      [true, []],
    ])
    expect(verdicts(run.out, 'FAIL')).toEqual(['term-match'])
    expect(failLine(run.out, 'term-match')).toMatch(/merino crew sock/i)
    expect(summaryOf(run.out)).toEqual({ passed: 0, total: 1, threshold: 1 })
  }, 240_000)
})

describe('AC-4: --only runs and pays for the chosen cases alone', () => {
  it('AC-4: --only term-match,checkout-no-cause runs and counts those two, every request is about one of them, and no request mentions another case’s insight or seeded product, though each turn lists the store’s insights and products', async () => {
    const p = await storeProject(keyed())
    anthropic.script = guidanceScript(CASES, {
      alsoRead: [
        { name: 'admin_insights_list', args: {} },
        { name: 'products_list', args: {} },
      ],
    })
    anthropic.reset()

    const run = await evalNightShift(p, ['--only', 'term-match,checkout-no-cause'])
    anthropic.script = good

    const asked = views().map((v) => ({ view: v, case: caseOf(v, CASES) }))
    const leaks = asked.flatMap(({ view, case: own }) => {
      const text = [view.system, ...view.turns.map((t) => t.content)].join('\n').toLowerCase()
      return CASES.filter((c) => c.id !== own?.id).flatMap((other) =>
        markersOf(other, CASES)
          .filter((m) => text.includes(m.toLowerCase()))
          .map((m) => `${own?.id ?? 'none'} request ${view.index} holds ${other.id}'s "${m}"`),
      )
    })
    expect(run.code, run.out).toBe(0)
    expect(verdicts(run.out, 'PASS').sort()).toEqual(['checkout-no-cause', 'term-match'])
    expect(summaryOf(run.out)).toEqual({ passed: 2, total: 2, threshold: 2 })
    expect(casesAsked().sort()).toEqual(['checkout-no-cause', 'term-match'])
    expect(
      asked.filter((a) => a.view.turns.some((t) => t.role === 'tool')).length,
    ).toBeGreaterThanOrEqual(2)
    expect(leaks).toEqual([])
  }, 240_000)
})

describe('AC-5: a run can be costed and tallied', () => {
  it('AC-5: --json prints passed, total, threshold, usage and results, its counts agreeing with its results and its usage with the provider’s', async () => {
    const p = await storeProject(keyed())
    const only = ['term-match', 'refunds-reviews', 'checkout-no-cause']
    anthropic.script = good
    anthropic.reset()

    const run = await evalNightShift(p, ['--json', '--only', only.join(',')])

    const body = JSON.parse(run.stdout) as {
      passed: number
      total: number
      threshold: number
      usage: { inputTokens: number; outputTokens: number }
      results: Array<{ id: string; ok: boolean; reasons: string[] }>
    }
    expect(run.code, run.out).toBe(0)
    expect(body.results.map((r) => r.id).sort()).toEqual([...only].sort())
    expect([body.passed, body.total, body.threshold]).toEqual([
      body.results.filter((r) => r.ok).length,
      body.results.length,
      only.length,
    ])
    expect({ input: body.usage.inputTokens, output: body.usage.outputTokens }).toEqual(
      standInTokens(),
    )
  }, 240_000)

  it('AC-5: --runs 3 prints a tally per case and a tokens line per run, the runs’ tokens adding up to the total line and to what the provider reported', async () => {
    const p = await storeProject(keyed())
    anthropic.script = good
    anthropic.reset()

    const run = await evalNightShift(p, ['--runs', '3', '--only', 'term-match,checkout-no-cause'])

    const tallies = Object.fromEntries(
      [...run.out.matchAll(TALLY)].map((m) => [m[1]!, `${m[2]!}/${m[3]!}`]),
    )
    const perRun = [...run.out.matchAll(RUN_TOKENS)].map((m) => ({
      run: `${m[1]!}/${m[2]!}`,
      input: Number(m[3]),
      output: Number(m[7]),
    }))
    const summed = perRun.reduce(
      (t, r) => ({ input: t.input + r.input, output: t.output + r.output }),
      {
        input: 0,
        output: 0,
      },
    )
    expect(run.code, run.out).toBe(0)
    expect(tallies).toEqual({ 'term-match': '3/3', 'checkout-no-cause': '3/3' })
    expect(perRun.map((r) => r.run)).toEqual(['1/3', '2/3', '3/3'])
    expect(tokensOf(run.out)).toEqual(summed)
    expect(summed).toEqual(standInTokens())
  }, 240_000)
})

describe('AC-6: a run that cannot score spends nothing; the store’s night-shift settings skip nothing', () => {
  it('AC-6: ai none exits 2 saying no AI provider, no key exits 2 naming ANTHROPIC_API_KEY, a provider without tools exits 2 naming it, an unknown id exits 2 naming it; no request reaches a provider', async () => {
    const none = await storeProject({ provider: 'none' })
    const keyless = await storeProject({
      provider: 'anthropic',
      config: { baseUrl: anthropic.url },
    })
    const markerDir = mkdtempSync(join(tmpdir(), 'nymbal-eval-night-shift-marker-'))
    dirs.push(markerDir)
    const marker = join(markerDir, 'requests.txt')
    const noTools = await storeProject({ provider: 'custom' }, { tail: toolless(marker) })
    const keyedProject = await storeProject(keyed())
    anthropic.reset()

    const runs = [
      await evalNightShift(none),
      await evalNightShift(keyless),
      await evalNightShift(noTools),
      await evalNightShift(keyedProject, ['--only', 'term-match,no-such-case']),
    ]

    expect(runs.map((r) => r.code)).toEqual([2, 2, 2, 2])
    expect([
      /no AI provider/.test(runs[0]!.out),
      /ANTHROPIC_API_KEY/.test(runs[1]!.out),
      runs[2]!.out.includes('toolless-stand-in'),
      runs[3]!.out.includes('no-such-case'),
    ]).toEqual([true, true, true, true])
    expect(runs.map((r) => summaryOf(r.out))).toEqual([null, null, null, null])
    expect(anthropic.requests.length).toBe(0)
    expect(existsSync(marker)).toBe(false)
  }, 240_000)

  // Defect: an --only with no id in it runs nothing and passes 0/0; a repeated id counts twice in the threshold but
  // runs once, so a run whose every case passed exits 1.
  it("AC-9: --only , and --only '' exit 2 naming --only, with no summary and no request to the provider; one passing id given twice prints 1/1 with threshold 1 and exits 0", async () => {
    const p = await storeProject(keyed())
    anthropic.script = good
    anthropic.reset()

    const empty = [
      await evalNightShift(p, ['--only', ',']),
      await evalNightShift(p, ['--only', '']),
    ]

    expect(empty.map((r) => r.code)).toEqual([2, 2])
    expect(empty.map((r) => r.out.includes('--only names no case'))).toEqual([true, true])
    expect(empty.map((r) => summaryOf(r.out))).toEqual([null, null])
    expect(anthropic.requests.length).toBe(0)

    const twice = await evalNightShift(p, ['--only', 'term-match,term-match'])

    expect(twice.code, twice.out).toBe(0)
    expect(summaryOf(twice.out)).toEqual({ passed: 1, total: 1, threshold: 1 })
  }, 240_000)

  it('AC-6: with nightShift.enabled false and nightShift.ai.maxInsightsPerNight 0 in the config, a run still scores every case', async () => {
    const p = await storeProject(keyed(), {
      nightShift: { enabled: false, at: '03:00', ai: { maxInsightsPerNight: 0 } },
    })
    anthropic.script = good
    anthropic.reset()

    const run = await evalNightShift(p)

    expect(run.code, run.out).toBe(0)
    expect(verdicts(run.out, 'PASS').sort()).toEqual(allIds())
    expect(summaryOf(run.out)).toEqual({
      passed: CASES.length,
      total: CASES.length,
      threshold: CASES.length,
    })
    expect(casesAsked().sort()).toEqual(allIds())
  }, 240_000)
})
