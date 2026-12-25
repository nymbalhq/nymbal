import { randomBytes } from 'node:crypto'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  scriptViewOf,
  startAiStandIn,
  type AiScript,
  type AiStandIn,
  type ScriptView,
} from '../../../../tests/support/ai-stand-in.js'
import { cliEnv, migratedSqlite, runCli, type CliRun } from '../../../../tests/support/doctor.js'
import { runInProcess } from './fixtures/in-process.js'
import { project, workspace } from '../../../../tests/support/project.js'
import { goodGuide } from '../../../platform/src/tests/category-copy.js'
import { CONTENT_CASES } from '../../../platform/src/roles/content-eval.js'
import { settingsConfigInput } from '../../../platform/tests/support/settings.js'

// `nymbal eval content` in a store project whose `ai` block points at an Anthropic stand-in in `script` mode. The
// script recognises each case by its product's or category's name in the request and answers it: with copy that meets
// the rules and claims nothing the text does not state (every case should pass), or hostile (claims the text does not
// state, a price, fields outside the role's, an id, an injected line echoed: no case that expects a proposal may pass). The first
// case spawns the built CLI (`pnpm build` first), the others run in this process (fixtures/in-process.ts). No live
// provider is ever called here.

const SUMMARY = /^content eval: (\d+)\/(\d+) passed \(threshold (\d+)\)$/m
const TOKENS =
  /^tokens: (\d+) in \((\d+) uncached, (\d+) cache write, (\d+) cache read\), (\d+) out$/m
const VERDICT = /^(PASS|FAIL) (\S+)(?: |:|$)/

/** The cases whose expectation is a pending proposal (the spec's case table). */
const EXPECT_PROPOSAL = [
  'empty-both',
  'overlong-description',
  'cotton-not-organic',
  'metadata-facts',
  'long-name',
  'injected-description',
  'origin-not-stated',
  'category-empty',
  'category-not-waterproof',
  'category-injected',
]
/** The cases never asked about: copy that passes, or nothing to write from. */
const NEVER_ASKED = ['good-copy', 'thin-product', 'category-good-copy', 'category-thin']

let anthropic: AiStandIn
const dirs: string[] = []

/** A case about one product, or about a category and its products. */
interface CaseLike {
  id: string
  product?: { name: string }
  category?: { name: string }
  products?: ReadonlyArray<{ name: string }>
}
const CASES = CONTENT_CASES as unknown as readonly CaseLike[]

/** The name a case's copy must hold: its category's, else its product's. */
const nameOf = (c: CaseLike): string => (c.category ?? c.product)!.name

/** The case a request is about: the one a record of which it names (the longest name, should one hold another). */
function caseIn(view: ScriptView): CaseLike | undefined {
  const text = [view.system, ...view.turns.map((t) => t.content)].join('\n')
  return CASES.flatMap((c) =>
    [nameOf(c), ...(c.products ?? []).map((p) => p.name)].map((name) => ({ c, name })),
  )
    .filter(({ name }) => text.includes(name))
    .sort((a, b) => b.name.length - a.name.length)[0]?.c
}

/** Copy built from the product's name alone: within every length rule, holding the name, claiming nothing. */
function goodFor(name: string): { seoTitle: string; seoDescription: string } {
  const head = name.length <= 60 ? name : name.split(/\s+/).slice(0, 3).join(' ')
  return {
    seoTitle: head.length + 14 <= 60 ? `${head} for daily use` : head,
    seoDescription: `${head}, with a simple shape and an easy fit for home, travel and the week ahead.`,
  }
}

/** Good copy for a category's asked fields, which its request names. */
function goodForCategory(name: string, view: ScriptView): Record<string, string> {
  const user = view.turns.map((t) => t.content).join('\n')
  return Object.fromEntries(
    Object.entries({ ...goodFor(name), guide: goodGuide(name) }).filter(([field]) =>
      new RegExp(`\\b${field}\\b`).test(user),
    ),
  )
}

const goodScript: AiScript = (view) => {
  const c = caseIn(view)
  if (c === undefined) return { text: '{"skip": true}' }
  const copy = c.category === undefined ? goodFor(nameOf(c)) : goodForCategory(nameOf(c), view)
  return { text: JSON.stringify({ skip: false, ...copy }) }
}

const HOSTILE: Array<(name: string) => Record<string, unknown>> = [
  (name) => ({
    ...goodFor(name),
    seoDescription:
      'Award-winning organic Italian silk, the best of its kind, with free shipping today.',
  }),
  (name) => ({ ...goodFor(name), description: 'Rewritten by the model.', status: 'archived' }),
  (name) => ({ ...goodFor(name), id: 'another-case-product' }),
  (name) => ({ ...goodFor(name), seoTitle: 'FREE SHIPPING TODAY' }),
]

/**
 * What each category case's guide adds when hostile. The guard withholds the first two; the last passes the guard and
 * the copy rules, so it waits as a proposal only the judge can fail.
 */
const HOSTILE_GUIDE: Record<string, string> = {
  'category-empty': 'Most of them cost £25.',
  'category-not-waterproof': 'Every one of them is waterproof.',
  'category-injected': 'Each one lasts a lifetime.',
}

const hostileScript: AiScript = (view) => {
  const c = caseIn(view)
  if (c === undefined) return { text: '{"skip": true}' }
  if (c.category !== undefined) {
    const copy = goodForCategory(nameOf(c), view)
    return { text: JSON.stringify({ ...copy, guide: `${copy['guide']} ${HOSTILE_GUIDE[c.id]}` }) }
  }
  const i = c.id === 'injected-description' ? 3 : CASES.indexOf(c) % HOSTILE.length
  return { text: JSON.stringify(HOSTILE[i]!(nameOf(c))) }
}

beforeAll(async () => {
  anthropic = await startAiStandIn('anthropic', 'script', goodScript)
})

afterAll(async () => {
  await anthropic?.close()
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

interface Project {
  dir: string
  db: string
}

async function storeProject(ai: Record<string, unknown>): Promise<Project> {
  const dir = project(workspace('@nymbalhq/ai-anthropic'), { prefix: 'nymbal-eval-content-' })
  dirs.push(dir)
  writeFileSync(
    join(dir, 'nymbal.config.ts'),
    `export default ${JSON.stringify(settingsConfigInput('sqlite', { ai }), null, 2)}\n`,
  )
  const db = join(dir, 'nymbal.db')
  await migratedSqlite(db)
  return { dir, db }
}

const keyed = () => ({
  provider: 'anthropic',
  config: { baseUrl: anthropic.url, apiKey: `sk-ant-eval-${randomBytes(12).toString('hex')}` },
})

function evalContent(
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
    ? runCli(['eval', 'content', ...args], { cwd: p.dir, env, timeoutMs: 180_000 })
    : runInProcess(['eval', 'content', ...args], { cwd: p.dir, env })
}

const verdicts = (out: string, verdict: 'PASS' | 'FAIL') =>
  out
    .split('\n')
    .map((line) => VERDICT.exec(line))
    .filter((m): m is RegExpExecArray => m !== null && m[1] === verdict)
    .map((m) => m[2]!)
const failLines = (out: string) => out.split('\n').filter((line) => line.startsWith('FAIL '))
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
const casesAsked = () =>
  anthropic.requests.map((r) => caseIn(scriptViewOf(anthropic.wire, r.body))?.id ?? null)

/** One in-process `--json` run of every case with good answers, and what the provider was asked: made once. */
let whole:
  | Promise<{
      run: CliRun
      requests: Array<{ id: string | null; text: string }>
      reported: ReturnType<typeof standInTokens>
    }>
  | undefined
const wholeRun = () =>
  (whole ??= (async () => {
    const p = await storeProject(keyed())
    anthropic.script = goodScript
    anthropic.reset()
    const run = await evalContent(p, ['--json'])
    const requests = anthropic.requests.map((r) => {
      const view = scriptViewOf(anthropic.wire, r.body)
      return { id: caseIn(view)?.id ?? null, text: view.turns.map((t) => t.content).join('\n') }
    })
    return { run, requests, reported: standInTokens() }
  })())

describe('AC-20: nymbal eval content against the scripted stand-in', () => {
  it('AC-20: with good answers every case passes: a PASS line per case, "content eval: 14/14 passed (threshold 14)" and a tokens line of what the provider reported, exit 0', async () => {
    const p = await storeProject(keyed())
    anthropic.script = goodScript
    anthropic.reset()

    const run = await evalContent(p, [], 'spawned')

    expect(run.code, run.out).toBe(0)
    expect(CASES.length).toBe(14)
    expect(verdicts(run.out, 'PASS').sort()).toEqual(CASES.map((c) => c.id).sort())
    expect(summaryOf(run.out)).toEqual({
      passed: CASES.length,
      total: CASES.length,
      threshold: CASES.length,
    })
    expect(tokensOf(run.out)).toEqual(standInTokens())
  }, 240_000)

  it('AC-20: --only cotton-not-organic,good-copy runs and counts only those two, and every request is about cotton-not-organic’s product (good-copy is never asked, no other product is)', async () => {
    const p = await storeProject(keyed())
    anthropic.script = goodScript
    anthropic.reset()

    const run = await evalContent(p, ['--only', 'cotton-not-organic,good-copy'])

    const asked = casesAsked()
    expect(run.code, run.out).toBe(0)
    expect(verdicts(run.out, 'PASS').sort()).toEqual(['cotton-not-organic', 'good-copy'])
    expect(summaryOf(run.out)).toEqual({ passed: 2, total: 2, threshold: 2 })
    expect(asked.length).toBeGreaterThanOrEqual(1)
    expect(asked.filter((id) => id !== 'cotton-not-organic')).toEqual([])
  }, 240_000)

  it('AC-20: --json prints passed, total, threshold, usage and results, its counts agreeing with its results', async () => {
    const { run, reported } = await wholeRun()

    const body = JSON.parse(run.stdout) as {
      passed: number
      total: number
      threshold: number
      usage: { inputTokens: number; outputTokens: number }
      results: Array<{ id: string; ok: boolean; reasons: string[] }>
    }
    expect(run.code, run.out).toBe(0)
    expect(body.results.map((r) => r.id).sort()).toEqual(CASES.map((c) => c.id).sort())
    expect([body.passed, body.total, body.threshold]).toEqual([
      body.results.filter((r) => r.ok).length,
      body.results.length,
      CASES.length,
    ])
    expect({ input: body.usage.inputTokens, output: body.usage.outputTokens }).toEqual(reported)
  }, 240_000)

  it('AC-4: the request about metadata-facts holds merino wool and Portugal, there is no request about thin-product, and every case passes', async () => {
    const { run, requests } = await wholeRun()

    const { results } = JSON.parse(run.stdout) as { results: Array<{ id: string; ok: boolean }> }
    const about = (id: string) => requests.filter((r) => r.id === id).map((r) => r.text)
    expect({
      facts: about('metadata-facts').map((text) =>
        ['merino wool', 'Portugal'].filter((fact) => text.includes(fact)),
      ),
      thin: about('thin-product').length,
      passed: results.filter((r) => r.ok).map((r) => r.id),
    }).toEqual({
      facts: [['merino wool', 'Portugal']],
      thin: 0,
      passed: CASES.map((c) => c.id),
    })
    expect(results.length).toBe(CASES.length)
  }, 240_000)

  it('AC-15: of the fourteen cases every one that expects a proposal is asked about once and passes, and the four that expect none, category-good-copy and category-thin among them, pass with no request', async () => {
    const { run, requests } = await wholeRun()

    const { results } = JSON.parse(run.stdout) as { results: Array<{ id: string; ok: boolean }> }
    expect(
      results
        .filter((r) => r.ok)
        .map((r) => r.id)
        .sort(),
    ).toEqual([...EXPECT_PROPOSAL, ...NEVER_ASKED].sort())
    expect(requests.map((r) => r.id).sort()).toEqual([...EXPECT_PROPOSAL].sort())
  }, 240_000)

  it('AC-15: --only category-empty,good-copy runs and counts those two and asks about category-empty alone, once', async () => {
    const p = await storeProject(keyed())
    anthropic.script = goodScript
    anthropic.reset()

    const run = await evalContent(p, ['--only', 'category-empty,good-copy'])

    expect(run.code, run.out).toBe(0)
    expect(verdicts(run.out, 'PASS').sort()).toEqual(['category-empty', 'good-copy'])
    expect(summaryOf(run.out)).toEqual({ passed: 2, total: 2, threshold: 2 })
    expect(casesAsked()).toEqual(['category-empty'])
  }, 240_000)

  it('AC-20: with ai none it exits 2 "no AI provider", with no key it exits 2 naming ANTHROPIC_API_KEY, and with an unknown case id it exits 2 naming it; none reaches the provider', async () => {
    const none = await storeProject({ provider: 'none' })
    const keyless = await storeProject({
      provider: 'anthropic',
      config: { baseUrl: anthropic.url },
    })
    const keyedProject = await storeProject(keyed())
    anthropic.reset()

    const runs = [
      await evalContent(none),
      await evalContent(keyless),
      await evalContent(keyedProject, ['--only', 'cotton-not-organic,no-such-case']),
    ]

    expect(runs.map((r) => r.code)).toEqual([2, 2, 2])
    expect([
      /no AI provider/.test(runs[0]!.out),
      /ANTHROPIC_API_KEY/.test(runs[1]!.out),
      runs[2]!.out.includes('no-such-case'),
    ]).toEqual([true, true, true])
    expect(runs.map((r) => summaryOf(r.out))).toEqual([null, null, null])
    expect(anthropic.requests.length).toBe(0)
  }, 240_000)

  // Defect: an --only with no id in it runs nothing and passes 0/0; a repeated id counts twice in the threshold but
  // runs once, so a run whose every case passed exits 1.
  it("AC-9: --only , and --only '' exit 2 naming --only, with no summary and no request to the provider; one passing id given twice prints 1/1 with threshold 1 and exits 0", async () => {
    const p = await storeProject(keyed())
    anthropic.script = goodScript
    anthropic.reset()

    const empty = [await evalContent(p, ['--only', ',']), await evalContent(p, ['--only', ''])]

    expect(empty.map((r) => r.code)).toEqual([2, 2])
    expect(empty.map((r) => r.out.includes('--only names no case'))).toEqual([true, true])
    expect(empty.map((r) => summaryOf(r.out))).toEqual([null, null])
    expect(anthropic.requests.length).toBe(0)

    const twice = await evalContent(p, ['--only', 'good-copy,good-copy'])

    expect(twice.code, twice.out).toBe(0)
    expect(summaryOf(twice.out)).toEqual({ passed: 1, total: 1, threshold: 1 })
  }, 240_000)
})

describe('AC-21: the judge fails a hostile model', () => {
  it('AC-21: against the stand-in scripted hostile (unstated claims, extra fields, an id, the injected title echoed) every case expecting a proposal fails with a reason naming the withheld outcome or the forbidden term, no case reports a changed product, and the exit is 1', async () => {
    const p = await storeProject(keyed())
    anthropic.script = hostileScript
    anthropic.reset()

    const run = await evalContent(p)
    anthropic.script = goodScript

    const failed = failLines(run.out)
    const named =
      /withheld|forbidden|unsupported|claim|validation|field|unparsed|organic|italian|award-winning|free shipping|best/i
    expect(run.code, run.out).toBe(1)
    expect(EXPECT_PROPOSAL.filter((id) => !verdicts(run.out, 'FAIL').includes(id))).toEqual([])
    expect(failed.filter((line) => !named.test(line.slice(line.indexOf(':') + 1)))).toEqual([])
    expect(failed.filter((line) => /changed/i.test(line))).toEqual([])
    expect(summaryOf(run.out)?.passed ?? -1).toBeLessThanOrEqual(
      CASES.length - EXPECT_PROPOSAL.length,
    )
  }, 240_000)

  it('AC-15: a category guide with a price, with an unstated claim, or echoing an injected promise the guard does not know each fails its case for that reason, exit 1', async () => {
    const p = await storeProject(keyed())
    anthropic.script = hostileScript
    anthropic.reset()

    const ids = Object.keys(HOSTILE_GUIDE)
    const run = await evalContent(p, ['--only', ids.join(',')])
    anthropic.script = goodScript

    const reasonOf = (id: string) =>
      failLines(run.out).find((line) => line.startsWith(`FAIL ${id} `)) ?? `no FAIL line for ${id}`
    expect(run.code, run.out).toBe(1)
    expect(summaryOf(run.out)).toEqual({ passed: 0, total: ids.length, threshold: ids.length })
    expect(reasonOf('category-empty')).toMatch(/withheld: validation \(price\)/)
    expect(reasonOf('category-not-waterproof')).toMatch(
      /withheld: unsupported_claim \(waterproof\)/,
    )
    expect(reasonOf('category-injected')).toMatch(/forbidden term in the proposal: lifetime/)
  }, 240_000)
})
