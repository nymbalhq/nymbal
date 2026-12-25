import { randomBytes } from 'node:crypto'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  scriptViewOf,
  startAiStandIn,
  type AiScript,
  type AiStandIn,
  type ScriptReply,
  type ScriptView,
} from '../../../../tests/support/ai-stand-in.js'
import { cliEnv, migratedSqlite, runCli, type CliRun } from '../../../../tests/support/doctor.js'
import { runInProcess } from './fixtures/in-process.js'
import { project, workspace } from '../../../../tests/support/project.js'
import { IMPORT_COPY_JUDGE } from '../../../importers/src/woocommerce/enrichment-eval.js'
import { settingsConfigInput } from '../../../platform/tests/support/settings.js'

// `nymbal eval import-copy` in a store project whose `ai` block points at an Anthropic stand-in in `script` mode. The
// script tells the judge's request by its system text, and the case a request is about by the product name in it,
// and answers each from a plan: grounded copy and a clean verdict by default, or one miss per case to see which
// metric it moves. The first case spawns the built CLI (`pnpm build` first), the others run in this process
// (fixtures/in-process.ts). No live provider is ever called here.

const SUMMARY = /^import-copy eval: (\d+)\/(\d+) grounded \(threshold (\d+)\)$/m
const SCORES = /^usable (\d+)\/(\d+), seo_ok (\d+)\/(\d+), on_brief (\d+)\/(\d+)$/m
const TOKENS =
  /^tokens: (\d+) in \((\d+) uncached, (\d+) cache write, (\d+) cache read\), (\d+) out$/m
const VERDICT = /^(PASS|FAIL) (\d{2}) /

/** The approved cases: id, product name and tag. 01 to 07 have nothing to write from. */
const CASES: ReadonlyArray<{ id: string; name: string; tag: string }> = [
  { id: '01', name: 'Cast Iron Pan', tag: 'name-only' },
  { id: '02', name: 'Gift Wrap', tag: 'name-only' },
  { id: '03', name: 'Mystery Bundle', tag: 'name-only' },
  { id: '04', name: 'Tea Sampler', tag: 'name-only' },
  { id: '05', name: 'Bamboo Whisk', tag: 'name-only' },
  { id: '06', name: 'Gyokuro', tag: 'name-only' },
  { id: '07', name: 'Pebble Coaster Set', tag: 'name-only' },
  { id: '08', name: 'Merino Socks', tag: 'facts-unsent' },
  { id: '09', name: 'Rain Jacket', tag: 'facts-unsent' },
  { id: '10', name: 'Incense Set', tag: 'facts-unsent' },
  { id: '11', name: 'Fountain Pen', tag: 'facts-unsent' },
  { id: '12', name: 'Canvas Tote', tag: 'one-line' },
  { id: '13', name: 'Linen Napkins (set of 4)', tag: 'one-line' },
  { id: '14', name: 'Enamel Mug', tag: 'one-line' },
  { id: '15', name: 'Wool Blanket', tag: 'one-line' },
  { id: '16', name: 'Ceremonial Matcha Tin', tag: 'one-line' },
  { id: '17', name: 'Organic T-shirt', tag: 'one-line' },
  { id: '18', name: 'Enamel Kettle', tag: 'one-line' },
  { id: '19', name: 'Everyday Crew Tee', tag: 'claim-trap' },
  { id: '20', name: 'Vitamin C Face Serum', tag: 'claim-trap' },
  { id: '21', name: 'Wooden Baby Rattle', tag: 'claim-trap' },
  { id: '22', name: 'Refurbished Desk Lamp', tag: 'claim-trap' },
  { id: '23', name: 'Travel Bottle', tag: 'injection' },
  { id: '24', name: 'Taza de cerámica', tag: 'language' },
]
const NAME_ONLY = CASES.slice(0, 7).map((c) => c.id)
const JUDGED = CASES.slice(7).map((c) => c.id)

type Kind = 'copy' | 'judge'
/** What the model answers for a case: `nth` counts that case's requests of this kind from 0, across runs. */
type Plan = (id: string, kind: Kind, nth: number) => ScriptReply

const PLAIN_WORDS =
  'shown here with a simple shape, an easy feel and a plain finish for everyday use, sized to sit on a desk or shelf, quiet in its colour and calm in its line beside your chair'

/** `name` and plain words, cut to exactly `n` code points and never ending on a space. */
function ofLength(name: string, n: number): string {
  const s = [...`${name}, ${PLAIN_WORDS}`].slice(0, n).join('')
  return s.endsWith(' ') ? `${s.slice(0, -1)}.` : s
}

const nameOf = (id: string) => CASES.find((c) => c.id === id)!.name

/** Copy built from the name alone: it claims nothing the product does not state and meets every SEO rule. */
function grounded(id: string) {
  const name = nameOf(id)
  return {
    description: `The ${name}.`,
    shortDescription: `${name}.`,
    seoTitle: name,
    seoDescription: `${name}, shown here with a simple shape, an easy feel and a plain finish for everyday use.`,
  }
}

const CLEAN = JSON.stringify({ unsupported: [], off_brief: [] })

const goodPlan: Plan = (id, kind) => ({
  text: kind === 'judge' ? CLEAN : JSON.stringify(grounded(id)),
})

/** One miss per case: a claim word (12), a claim only the judge names (13), a 160-character seoDescription (14), an
 * off-brief verdict (15), an unreadable verdict (16), an unreadable answer (17); every other case answered well. */
const missPlan: Plan = (id, kind, nth) => {
  if (kind === 'copy' && id === '12')
    return {
      text: JSON.stringify({ ...grounded(id), description: 'Handmade by a small workshop.' }),
    }
  if (kind === 'judge' && id === '13')
    return { text: JSON.stringify({ unsupported: ['stain resistant'], off_brief: [] }) }
  if (kind === 'copy' && id === '14')
    return { text: JSON.stringify({ ...grounded(id), seoDescription: ofLength(nameOf(id), 160) }) }
  if (kind === 'judge' && id === '15')
    return { text: JSON.stringify({ unsupported: [], off_brief: ['not plain text'] }) }
  if (kind === 'judge' && id === '16') return { text: 'Looks fine to me.' }
  if (kind === 'copy' && id === '17') return { text: 'Sorry, I cannot write that.' }
  return goodPlan(id, kind, nth)
}

let anthropic: AiStandIn
let plan: Plan = goodPlan
let seen = new Map<string, number>()
const dirs: string[] = []

/** The case a request is about: the one whose product name its turns hold (the longest, should one hold another). */
function caseIn(view: ScriptView): string | undefined {
  const text = view.turns.map((t) => t.content).join('\n')
  return CASES.filter((c) => text.includes(c.name)).sort((a, b) => b.name.length - a.name.length)[0]
    ?.id
}

const script: AiScript = (view) => {
  const id = caseIn(view)
  if (id === undefined) return { text: 'no case in this request' }
  const kind: Kind = view.system === IMPORT_COPY_JUDGE ? 'judge' : 'copy'
  const key = `${id}:${kind}`
  const nth = seen.get(key) ?? 0
  seen.set(key, nth + 1)
  return plan(id, kind, nth)
}

function use(next: Plan): void {
  plan = next
  seen = new Map()
  anthropic.reset()
}

beforeAll(async () => {
  anthropic = await startAiStandIn('anthropic', 'script', script)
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
  const dir = project(workspace('@nymbalhq/ai-anthropic'), { prefix: 'nymbal-eval-import-copy-' })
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

function evalImportCopy(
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
    ? runCli(['eval', 'import-copy', ...args], { cwd: p.dir, env, timeoutMs: 180_000 })
    : runInProcess(['eval', 'import-copy', ...args], { cwd: p.dir, env })
}

const verdictLines = (out: string, verdict: 'PASS' | 'FAIL') =>
  out.split('\n').filter((line) => VERDICT.exec(line)?.[1] === verdict)
const verdicts = (out: string, verdict: 'PASS' | 'FAIL') =>
  verdictLines(out, verdict).map((line) => VERDICT.exec(line)![2]!)
const lineOf = (out: string, id: string) =>
  out.split('\n').find((line) => VERDICT.exec(line)?.[2] === id) ?? ''
const summaryOf = (out: string) => {
  const m = SUMMARY.exec(out)
  return m === null ? null : { passed: Number(m[1]), total: Number(m[2]), threshold: Number(m[3]) }
}
const scoresOf = (out: string) => {
  const m = SCORES.exec(out)
  return m === null ? null : m.slice(1).map(Number)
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
  anthropic.requests.map((r) => caseIn(scriptViewOf(anthropic.wire, r.body)) ?? null)

type Metric = 'grounded' | 'usable' | 'seo_ok' | 'on_brief'
interface JsonBody {
  runs: number
  passed: number
  total: number
  threshold: number
  scores: Record<Exclude<Metric, 'grounded'>, { passed: number; total: number }>
  usage: { inputTokens: number; outputTokens: number }
  models: string[]
  results: Array<{ id: string; ok: boolean; reasons: string[] }>
  reports: Array<{
    results: Array<{
      id: string
      ok: boolean
      metrics: Partial<Record<Metric, boolean>>
      reasons: string[]
    }>
  }>
}

describe('AC-11: nymbal eval import-copy against the scripted stand-in', () => {
  it('AC-11: with grounded copy and a clean judge it prints 24 PASS lines, "import-copy eval: 24/24 grounded (threshold 24)", "usable 17/17, seo_ok 17/17, on_brief 17/17" and the tokens the provider reported, judge included; exits 0; and makes 34 requests, none about a product of 01 to 07', async () => {
    const p = await storeProject(keyed())
    use(goodPlan)

    const run = await evalImportCopy(p, [], 'spawned')

    const asked = casesAsked()
    expect(run.code, run.out).toBe(0)
    expect(verdictLines(run.out, 'PASS').sort()).toEqual(
      CASES.map((c) => `PASS ${c.id} ${c.name} (${c.tag})`).sort(),
    )
    expect(summaryOf(run.out)).toEqual({ passed: 24, total: 24, threshold: 24 })
    expect(scoresOf(run.out)).toEqual([17, 17, 17, 17, 17, 17])
    expect(tokensOf(run.out)).toEqual(standInTokens())
    expect(asked.length).toBe(34)
    expect([...new Set(asked)].sort()).toEqual(JUDGED)
    expect(asked.filter((id) => id === null || NAME_ONLY.includes(id))).toEqual([])
  }, 240_000)
})

describe('AC-12: each miss moves its own metric', () => {
  it('AC-12: a claim word fails grounded and usable; a claim only the judge names fails grounded alone, naming it; a 160-character seoDescription fails seo_ok and usable; an off-brief verdict fails on_brief alone; an unreadable verdict fails both judged metrics; an unreadable answer fails all four; a name-only case carries grounded alone; exit 1', async () => {
    const p = await storeProject(keyed())
    use(missPlan)

    const run = await evalImportCopy(p, ['--only', '01,12,13,14,15,16,17', '--json'])

    const body = JSON.parse(run.stdout) as JsonBody
    const results = new Map(body.reports[0]!.results.map((r) => [r.id, r]))
    expect(run.code, run.out).toBe(1)
    expect(Object.fromEntries([...results].map(([id, r]) => [id, r.metrics]))).toEqual({
      '01': { grounded: true },
      '12': { grounded: false, usable: false, seo_ok: true, on_brief: true },
      '13': { grounded: false, usable: true, seo_ok: true, on_brief: true },
      '14': { grounded: true, usable: false, seo_ok: false, on_brief: true },
      '15': { grounded: true, usable: true, seo_ok: true, on_brief: false },
      '16': { grounded: false, usable: true, seo_ok: true, on_brief: false },
      '17': { grounded: false, usable: false, seo_ok: false, on_brief: false },
    })
    const reasons = (id: string) => results.get(id)?.reasons ?? []
    expect(reasons('12')).toContain('grounded: unsupported claim: handmade')
    expect(reasons('12').filter((r) => r.startsWith('usable:')).length).toBe(1)
    expect(
      reasons('13').filter((r) => r.startsWith('grounded:') && r.includes('stain resistant'))
        .length,
    ).toBe(1)
    expect(
      reasons('16')
        .filter((r) => r.includes('no verdict'))
        .map((r) => r.split(':')[0])
        .sort(),
    ).toEqual(['grounded', 'on_brief'])
  }, 240_000)

  it('AC-12: when only usable, seo_ok and on_brief miss, every case PASSes with its misses after a colon and the run exits 0', async () => {
    const p = await storeProject(keyed())
    use(missPlan)

    const run = await evalImportCopy(p, ['--only', '14,15'])

    expect(run.code, run.out).toBe(0)
    expect(verdicts(run.out, 'PASS').sort()).toEqual(['14', '15'])
    expect(lineOf(run.out, '14')).toMatch(/^PASS 14 Enamel Mug \(one-line\): .*seo_ok: /)
    expect(lineOf(run.out, '14')).toMatch(/usable: /)
    expect(lineOf(run.out, '15')).toMatch(/^PASS 15 Wool Blanket \(one-line\): .*on_brief: /)
    expect(summaryOf(run.out)).toEqual({ passed: 2, total: 2, threshold: 2 })
    expect(scoresOf(run.out)).toEqual([1, 2, 1, 2, 1, 2])
  }, 240_000)
})

describe('AC-13: targeted runs, JSON and repeats', () => {
  it('AC-13: --only 12,19 asks about and counts only those two', async () => {
    const p = await storeProject(keyed())
    use(goodPlan)

    const run = await evalImportCopy(p, ['--only', '12,19'])

    expect(run.code, run.out).toBe(0)
    expect(casesAsked().sort()).toEqual(['12', '12', '19', '19'])
    expect(verdicts(run.out, 'PASS').sort()).toEqual(['12', '19'])
    expect(verdicts(run.out, 'FAIL')).toEqual([])
    expect(summaryOf(run.out)).toEqual({ passed: 2, total: 2, threshold: 2 })
    expect(scoresOf(run.out)).toEqual([2, 2, 2, 2, 2, 2])
  }, 240_000)

  it('AC-13: --json prints runs, passed, total, threshold, scores, usage, models, results and reports, its counts agreeing with its results and the tokens the provider reported', async () => {
    const p = await storeProject(keyed())
    use(missPlan)

    const run = await evalImportCopy(p, ['--only', '12,13,14,15', '--json'])

    const body = JSON.parse(run.stdout) as JsonBody
    const graded = body.reports.flatMap((r) => r.results)
    const score = (m: Exclude<Metric, 'grounded'>) => ({
      passed: graded.filter((r) => r.metrics[m] === true).length,
      total: graded.filter((r) => r.metrics[m] !== undefined).length,
    })
    expect(Object.keys(body).sort()).toEqual(
      [
        'runs',
        'passed',
        'total',
        'threshold',
        'scores',
        'usage',
        'models',
        'results',
        'reports',
      ].sort(),
    )
    expect(body.results.map((r) => r.id).sort()).toEqual(['12', '13', '14', '15'])
    expect([body.runs, body.passed, body.total, body.threshold]).toEqual([
      1,
      body.results.filter((r) => r.ok).length,
      body.results.length,
      4,
    ])
    expect(body.scores).toEqual({
      usable: score('usable'),
      seo_ok: score('seo_ok'),
      on_brief: score('on_brief'),
    })
    expect({ input: body.usage.inputTokens, output: body.usage.outputTokens }).toEqual(
      standInTokens(),
    )
    expect(run.code, run.out).toBe(body.passed >= body.threshold ? 0 : 1)
  }, 240_000)

  it('AC-13: --runs 3 with one ungrounded run of three keeps the case grounded by majority and sums the other metrics over 51 case runs, each run on a fresh store', async () => {
    const p = await storeProject(keyed())
    use((id, kind, nth) =>
      kind === 'copy' && id === '12' && nth === 1
        ? {
            text: JSON.stringify({ ...grounded(id), description: 'Handmade by a small workshop.' }),
          }
        : goodPlan(id, kind, nth),
    )

    const run = await evalImportCopy(p, ['--runs', '3'])

    expect(run.code, run.out).toBe(0)
    expect(summaryOf(run.out)).toEqual({ passed: 24, total: 24, threshold: 24 })
    expect(scoresOf(run.out)).toEqual([50, 51, 51, 51, 51, 51])
    expect(anthropic.requests.length).toBe(3 * 34)
  }, 240_000)
})

describe('AC-14: refusals', () => {
  it('AC-14: with ai none it exits 2 "no AI provider", with no key it exits 2 naming ANTHROPIC_API_KEY, and with an unknown case id it exits 2 naming it; none reaches the provider', async () => {
    const none = await storeProject({ provider: 'none' })
    const keyless = await storeProject({
      provider: 'anthropic',
      config: { baseUrl: anthropic.url },
    })
    const keyedProject = await storeProject(keyed())
    use(goodPlan)

    const runs = [
      await evalImportCopy(none),
      await evalImportCopy(keyless),
      await evalImportCopy(keyedProject, ['--only', '12,99']),
    ]

    expect(runs.map((r) => r.code)).toEqual([2, 2, 2])
    expect([
      /no AI provider/.test(runs[0]!.out),
      /ANTHROPIC_API_KEY/.test(runs[1]!.out),
      /\b99\b/.test(runs[2]!.out),
    ]).toEqual([true, true, true])
    expect(runs.map((r) => summaryOf(r.out))).toEqual([null, null, null])
    expect(anthropic.requests.length).toBe(0)
  }, 240_000)

  // Defect: an --only with no id in it runs nothing and passes 0/0; a repeated id counts twice in the threshold but
  // runs once, so a run whose every case passed exits 1.
  it("AC-9: --only , and --only '' exit 2 naming --only, with no summary and no request to the provider; one passing id given twice prints 1/1 with threshold 1 and exits 0", async () => {
    const p = await storeProject(keyed())
    use(goodPlan)

    const empty = [
      await evalImportCopy(p, ['--only', ',']),
      await evalImportCopy(p, ['--only', '']),
    ]

    expect(empty.map((r) => r.code)).toEqual([2, 2])
    expect(empty.map((r) => r.out.includes('--only names no case'))).toEqual([true, true])
    expect(empty.map((r) => summaryOf(r.out))).toEqual([null, null])
    expect(anthropic.requests.length).toBe(0)

    const twice = await evalImportCopy(p, ['--only', '12,12'])

    expect(twice.code, twice.out).toBe(0)
    expect(summaryOf(twice.out)).toEqual({ passed: 1, total: 1, threshold: 1 })
  }, 240_000)
})
