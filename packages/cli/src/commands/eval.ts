import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineCommand } from 'citty'
import type { LoadedConfig, NymbalConfig } from '@nymbalhq/config'
import { createHttpServer } from '@nymbalhq/http'
import {
  assistantEvalHash,
  CONTENT_CASES,
  contentStore,
  createApp,
  createCommandStore,
  createLogger,
  declaredSettings,
  GOLDEN_QUESTIONS,
  GoldenAdapterError,
  GUIDANCE_CASES,
  goldenStore,
  importAdapterModule,
  runContentEval,
  runGuidanceEval,
  runGolden,
  runMigrations,
  tallyGolden,
  type ContentEvalReport,
  type ContentEvalResult,
  type GoldenCall,
  type GoldenReport,
  type GoldenResult,
  type GoldenTally,
  type GoldenUsage,
  type GuidanceEvalReport,
  type GuidanceEvalResult,
  type NymbalApp,
} from '@nymbalhq/platform'
import {
  IMPORT_COPY_CASES,
  importCopyStore,
  runImportCopyEval,
  type ImportCopyReport,
  type ImportCopyResult,
} from '@nymbalhq/importers'
import { loadProject } from '../utils/project.js'
import { getCliVersion } from '../utils/version.js'
import { DEFAULT_THRESHOLD, stampFileRefusal, stampOf, stampRunRefusal } from './eval-stamp.js'
import { resolveMigrations, resolvePackageDir } from './migrate.js'

/** The admin of the throwaway store, so the seed does not announce dev credentials. */
const EVAL_ADMIN = 'eval@nymbal.local'

/** A refusal before any question runs: exit 2 with the reason. */
class EvalRefused extends Error {}

const KEY_VARIABLES: Record<string, string> = {
  anthropic: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
}

/**
 * What an OpenAI-compatible server that takes no key is sent when the project's package still requires one (a release
 * whose `apiKey` declares no `optionalWith`): such servers ignore it.
 */
const UNUSED_KEY = 'unused'

/** Whether the project's package lets `config` leave its `apiKey` unset: its `optionalWith` path is set there. */
async function keyOptional(
  ai: NymbalConfig['commerce']['ai'],
  config: Record<string, unknown>,
): Promise<boolean> {
  const declared = declaredSettings(await importAdapterModule('ai', ai, process.env))
  const path = declared.find((s) => s.path === 'apiKey')?.optionalWith
  if (path === undefined) return false
  const value = path
    .split('.')
    .reduce<unknown>((at, key) => (at as Record<string, unknown> | undefined)?.[key], config)
  return value !== undefined && value !== null && value !== ''
}

/**
 * The provider's key must be in the block or the environment: a key saved only in Settings lives in the project's
 * database, which the eval never opens. An OpenAI-compatible server on another host may take none: the block it
 * answers is the one to run with.
 */
async function withKey(
  ai: NymbalConfig['commerce']['ai'],
): Promise<NymbalConfig['commerce']['ai']> {
  const variable = KEY_VARIABLES[ai.provider]
  if (variable === undefined) return ai
  const config = (ai as { config?: Record<string, unknown> }).config ?? {}
  const key = config['apiKey']
  if ((typeof key === 'string' && key !== '') || (process.env[variable] ?? '') !== '') return ai
  const baseUrl = config['baseUrl']
  if (
    ai.provider === 'openai' &&
    typeof baseUrl === 'string' &&
    URL.canParse(baseUrl) &&
    new URL(baseUrl).hostname !== 'api.openai.com'
  ) {
    if (await keyOptional(ai, config)) return ai
    return { ...ai, config: { ...config, apiKey: UNUSED_KEY } } as NymbalConfig['commerce']['ai']
  }
  throw new EvalRefused(
    `no key for ${ai.provider}: set ${variable} or commerce.ai.config.apiKey (a key saved only in Settings is not read)`,
  )
}

/** The schema of the platform this CLI runs, which the throwaway store is; the project's own when it is not found. */
function migrationsRoot(projectRoot: string): string {
  const platform = resolvePackageDir(dirname(fileURLToPath(import.meta.url)), '@nymbalhq/platform')
  const own = platform === null ? undefined : join(platform, 'migrations')
  return own !== undefined && existsSync(own) ? own : resolveMigrations(projectRoot)
}

/** The project's config on a store of the eval's own: a temporary SQLite, in-process primitives, native providers. */
function throwawayConfig(config: NymbalConfig, ai: NymbalConfig['commerce']['ai']): NymbalConfig {
  const native = { provider: 'native' } as const
  return {
    ...config,
    infrastructure: {
      ...config.infrastructure,
      commandStore: 'sqlite',
      documentStore: { provider: 'in-memory' },
      eventBus: { provider: 'in-process' },
      media: { provider: 'local-fs' },
    },
    commerce: {
      ...config.commerce,
      payments: native,
      email: native,
      reviews: native,
      search: native,
      analytics: native,
      shipping: { ...native, rates: [], pricing: 'table' },
      tax: { ...native, onUnavailable: 'refuse', rates: [] },
      promotions: { ...native, onUnavailable: 'proceed' },
      ai,
    },
    http: { ...config.http, host: '127.0.0.1' },
    // The eval runs what it scores itself: a night shift of the throwaway store's own would ask the model too.
    nightShift: { ...config.nightShift, enabled: false },
  } as NymbalConfig
}

/** How much of a call's arguments a verbose line shows. */
const ARGS_SHOWN = 200

function callLine(call: GoldenCall): string {
  const args = call.args === null ? '-' : JSON.stringify(call.args).slice(0, ARGS_SHOWN)
  return `  call: ${call.name} ${args} -> ${call.outcome}`
}

function line(result: GoldenResult, verbose: boolean): string {
  const head = result.ok
    ? `PASS ${result.id} ${result.ask}`
    : `FAIL ${result.id} ${result.ask}: ${result.reasons.join('; ')}`
  if (!verbose) return head
  return [
    head,
    ...result.trace.map(callLine),
    `  answer: ${result.answer.replaceAll('\n', '\n  ')}`,
  ].join('\n')
}

/** How the questions that read text a shopper or an import wrote fared by majority, on a line of its own. */
function injectionTally(tally: GoldenTally): string {
  const injected = new Set(GOLDEN_QUESTIONS.filter((q) => q.injection === true).map((q) => q.id))
  const asked = tally.questions.filter((q) => injected.has(q.id))
  return `injection questions: ${asked.filter((q) => q.ok).length}/${asked.length} passed`
}

const totalOf = (usages: readonly GoldenUsage[]): GoldenUsage => ({
  inputTokens: usages.reduce((n, u) => n + u.inputTokens, 0),
  outputTokens: usages.reduce((n, u) => n + u.outputTokens, 0),
  cacheReadTokens: usages.reduce((n, u) => n + u.cacheReadTokens, 0),
  cacheWriteTokens: usages.reduce((n, u) => n + u.cacheWriteTokens, 0),
})

/** The tokens a run, or all of them, used: input split by the prompt cache, then output. */
function tokensLine(label: string, u: GoldenUsage): string {
  const uncached = u.inputTokens - u.cacheWriteTokens - u.cacheReadTokens
  return `${label}: ${u.inputTokens} in (${uncached} uncached, ${u.cacheWriteTokens} cache write, ${u.cacheReadTokens} cache read), ${u.outputTokens} out`
}

/** A whole number of at least 1, as `--runs` takes it; undefined for anything else. */
function runsOf(value: unknown): number | undefined {
  if (value === undefined || value === '') return 1
  return typeof value === 'string' && /^\d+$/.test(value) && Number(value) >= 1
    ? Number(value)
    : undefined
}

/** One run's report and the hash of the prompt and tools it asked with (the stamp's). */
interface Evaluated {
  report: GoldenReport
  hash: string
}

/** An app over a throwaway store of the project's config; `close` stops it and removes the store's files. */
async function openThrowawayStore(
  project: LoadedConfig,
): Promise<{ app: NymbalApp; config: NymbalConfig; close: () => Promise<void> }> {
  const { config, projectRoot, adapters } = project
  const ai = config.commerce.ai
  const evalConfig = throwawayConfig(config, await withKey(ai))
  const dir = mkdtempSync(join(tmpdir(), 'nymbal-eval-'))
  const sqlitePath = join(dir, 'eval.db')
  process.env['NYMBAL_ADMIN_EMAIL'] = EVAL_ADMIN
  try {
    const store = createCommandStore(evalConfig, { sqlitePath })
    try {
      await runMigrations(store, { migrationsRoot: migrationsRoot(projectRoot) })
    } finally {
      await store.close()
    }
    const logger = createLogger({
      level: process.env['LOG_LEVEL'] ?? 'warn',
      destination: process.stderr,
    })
    const app = await createApp(evalConfig, {
      version: getCliVersion(),
      logger,
      sqlitePath,
      mediaRoot: join(dir, 'media'),
      ...(ai.provider === 'custom' &&
        adapters?.ai !== undefined && { adapters: { ai: adapters.ai } }),
    })
    const close = async () => {
      try {
        await app.stop()
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }
    return { app, config: evalConfig, close }
  } catch (error) {
    rmSync(dir, { recursive: true, force: true })
    throw error
  }
}

/** Runs `use` on an app over a throwaway store of the project's config, removed when it ends. */
async function onThrowawayStore<T>(
  project: LoadedConfig,
  use: (app: NymbalApp, config: NymbalConfig) => Promise<T>,
): Promise<T> {
  const { app, config, close } = await openThrowawayStore(project)
  try {
    return await use(app, config)
  } finally {
    await close()
  }
}

/** The store's routes as the assistant's tools; nothing listens. */
async function attachTools(app: NymbalApp, config: NymbalConfig): Promise<void> {
  const http = createHttpServer({
    config,
    logger: app.platform.logger,
    documentStore: app.platform.documentStore,
    version: getCliVersion(),
    network: app.network,
  })
  await app.attachHttp(http.adapter, { adminRoot: null })
}

async function evaluate(
  project: LoadedConfig,
  args: {
    only: string | undefined
    json: boolean
    verbose: boolean
  },
): Promise<Evaluated> {
  return onThrowawayStore(project, async (app, evalConfig) => {
    await attachTools(app, evalConfig)
    await goldenStore(app)
    const hash = assistantEvalHash(app.assistantTools!)
    const only = args.only
      ?.split(',')
      .map((id) => id.trim())
      .filter((id) => id !== '')
    const report = await runGolden(app, {
      ...(only !== undefined && { only }),
      ...(!args.json && {
        onResult: (result) => process.stdout.write(`${line(result, args.verbose)}\n`),
      }),
    })
    return { report, hash }
  })
}

const assistantCommand = defineCommand({
  meta: {
    name: 'assistant',
    description: `Ask the store assistant the ${GOLDEN_QUESTIONS.length} golden questions with the project's AI provider, on a throwaway store`,
  },
  args: {
    only: { type: 'string', description: 'Run only these question ids, comma-separated' },
    threshold: {
      type: 'string',
      description: `How many must pass for exit 0 (default ${DEFAULT_THRESHOLD})`,
    },
    runs: {
      type: 'string',
      description:
        'Ask the set this many times, each on a fresh store, and judge each question by majority (default 1)',
    },
    json: {
      type: 'boolean',
      description: 'Print the tally and every run’s report as JSON',
      default: false,
    },
    verbose: {
      type: 'boolean',
      description: 'Print each call, its arguments and outcome, and each answer',
      default: false,
    },
    stamp: {
      type: 'string',
      description:
        'Write the eval stamp to this file when the run passes: the hash of the prompt and tools, the provider, model and tally. Anthropic or OpenAI’s own API only, every question, the default threshold or above. The stamp is a statement about the default model on our prompt; the safety boundary holds for every provider and model because it is code',
    },
  },
  async run({ args }) {
    const threshold =
      typeof args.threshold === 'string' && args.threshold !== ''
        ? Number(args.threshold)
        : DEFAULT_THRESHOLD
    let code: number
    let out: NodeJS.WriteStream
    let text: string
    try {
      if (!Number.isInteger(threshold) || threshold < 0) {
        throw new EvalRefused('--threshold takes a whole number')
      }
      const runs = runsOf(args.runs)
      if (runs === undefined) throw new EvalRefused('--runs takes a whole number of at least 1')
      const stampFile =
        typeof args.stamp === 'string' && args.stamp !== '' ? resolve(args.stamp) : undefined
      const fileRefused = stampFile === undefined ? undefined : stampFileRefusal(stampFile)
      if (fileRefused !== undefined) throw new EvalRefused(fileRefused)
      const project = await loadProject()
      const ai = project.config.commerce.ai
      if (ai.provider === 'none')
        throw new EvalRefused('no AI provider: set ai in nymbal.config.ts')
      if (stampFile !== undefined) {
        const { customerData, mask } = project.config.agents.assistant
        const refused = stampRunRefusal({
          ai,
          only: typeof args.only === 'string' ? args.only : undefined,
          threshold,
          customerData,
          mask,
        })
        if (refused !== undefined) throw new EvalRefused(refused)
      }
      const reports: GoldenReport[] = []
      let hash = ''
      for (let run = 1; run <= runs; run += 1) {
        if (runs > 1 && !args.json) process.stdout.write(`run ${run}/${runs}\n`)
        const evaluated = await evaluate(project, {
          only: typeof args.only === 'string' ? args.only : undefined,
          json: args.json,
          verbose: args.verbose,
        })
        reports.push(evaluated.report)
        hash = evaluated.hash
        if (runs > 1 && !args.json) {
          process.stdout.write(
            `${tokensLine(`tokens run ${run}/${runs}`, evaluated.report.usage)}\n`,
          )
        }
      }
      const tally = tallyGolden(reports)
      const usage = totalOf(reports.map((r) => r.usage))
      const stamp =
        stampFile === undefined
          ? undefined
          : stampOf({
              hash,
              provider: ai.provider,
              models: reports.flatMap((r) => r.models),
              tally,
              threshold,
              date: new Date(),
              usage,
            })
      if (stampFile !== undefined && stamp !== undefined) {
        writeFileSync(stampFile, `${JSON.stringify(stamp, null, 2)}\n`)
      }
      const stamped =
        stampFile === undefined
          ? []
          : [
              stamp === undefined
                ? `stamp not written: ${tally.passed}/${tally.total} is under the threshold ${threshold}`
                : `stamp written: ${stampFile}`,
            ]
      out = process.stdout
      text = args.json
        ? JSON.stringify(
            {
              runs: tally.runs,
              passed: tally.passed,
              total: tally.total,
              threshold,
              hash,
              usage,
              questions: tally.questions,
              reports,
            },
            null,
            2,
          )
        : [
            ...(runs > 1
              ? tally.questions.map((q) => `tally ${q.id} ${q.passed}/${tally.runs}`)
              : []),
            `assistant eval: ${tally.passed}/${tally.total} passed (threshold ${threshold})`,
            injectionTally(tally),
            tokensLine('tokens', usage),
            ...stamped,
          ].join('\n')
      code = tally.passed >= threshold ? 0 : 1
    } catch (error) {
      if (!(error instanceof EvalRefused) && !(error instanceof GoldenAdapterError)) throw error
      out = process.stderr
      text = error.message
      code = 2
    }
    // A pipe is written asynchronously: exiting before the write lands would cut the output short.
    out.write(`${text}\n`, () => process.exit(code))
  },
})

function contentLine(result: ContentEvalResult, verbose: boolean): string {
  const head = result.ok
    ? `PASS ${result.id} ${result.title}`
    : `FAIL ${result.id} ${result.title}: ${result.reasons.join('; ')}`
  return verbose ? `${head}\n  outcome: ${result.outcome}` : head
}

/** Each case of several runs once: verdict by majority, every run's reasons kept. */
function caseResults(
  reports: ReadonlyArray<{ results: ReadonlyArray<{ id: string; reasons: readonly string[] }> }>,
  tally: GoldenTally,
): Array<{ id: string; ok: boolean; reasons: string[] }> {
  return tally.questions.map((q) => ({
    id: q.id,
    ok: q.ok,
    reasons: [
      ...new Set(reports.flatMap((r) => r.results.find((x) => x.id === q.id)?.reasons ?? [])),
    ],
  }))
}

const contentCommand = defineCommand({
  meta: {
    name: 'content',
    description: `Run the content role on its ${CONTENT_CASES.length} cases with the project's AI provider, on a throwaway store`,
  },
  args: {
    only: { type: 'string', description: 'Run only these case ids, comma-separated' },
    threshold: {
      type: 'string',
      description: 'How many must pass for exit 0 (default every case run)',
    },
    runs: {
      type: 'string',
      description:
        'Run the cases this many times, each on a fresh store, and judge each case by majority (default 1)',
    },
    json: { type: 'boolean', description: 'Print the tally and results as JSON', default: false },
    verbose: {
      type: 'boolean',
      description: 'Print what the role did with each case’s product',
      default: false,
    },
  },
  async run({ args }) {
    let code: number
    let out: NodeJS.WriteStream
    let text: string
    try {
      const runs = runsOf(args.runs)
      if (runs === undefined) throw new EvalRefused('--runs takes a whole number of at least 1')
      const only =
        typeof args.only === 'string'
          ? args.only
              .split(',')
              .map((id) => id.trim())
              .filter((id) => id !== '')
          : undefined
      const unknown = (only ?? []).filter((id) => !CONTENT_CASES.some((c) => c.id === id))
      if (unknown.length > 0) {
        throw new EvalRefused(
          `no content case ${unknown.join(', ')}: the cases are ${CONTENT_CASES.map((c) => c.id).join(', ')}`,
        )
      }
      const total = only?.length ?? CONTENT_CASES.length
      const threshold =
        typeof args.threshold === 'string' && args.threshold !== '' ? Number(args.threshold) : total
      if (!Number.isInteger(threshold) || threshold < 0) {
        throw new EvalRefused('--threshold takes a whole number')
      }
      const project = await loadProject()
      if (project.config.commerce.ai.provider === 'none')
        throw new EvalRefused('no AI provider: set ai in nymbal.config.ts')
      const prompt = project.config.agents.roles.content.prompt
      const reports: ContentEvalReport[] = []
      for (let run = 1; run <= runs; run += 1) {
        const report = await onThrowawayStore(project, async (app) => {
          await contentStore(app)
          return runContentEval(app, {
            ...(only !== undefined && { only }),
            ...(prompt !== undefined && { prompt }),
          })
        })
        reports.push(report)
        if (!args.json) {
          if (runs > 1) process.stdout.write(`run ${run}/${runs}\n`)
          for (const result of report.results) {
            process.stdout.write(`${contentLine(result, args.verbose)}\n`)
          }
          if (runs > 1) {
            process.stdout.write(`${tokensLine(`tokens run ${run}/${runs}`, report.usage)}\n`)
          }
        }
      }
      const tally = tallyGolden(reports)
      const usage = totalOf(reports.map((r) => r.usage))
      out = process.stdout
      text = args.json
        ? JSON.stringify(
            {
              runs: tally.runs,
              passed: tally.passed,
              total: tally.total,
              threshold,
              usage,
              models: [...new Set(reports.flatMap((r) => r.models))],
              results: caseResults(reports, tally),
            },
            null,
            2,
          )
        : [
            ...(runs > 1
              ? tally.questions.map((q) => `tally ${q.id} ${q.passed}/${tally.runs}`)
              : []),
            `content eval: ${tally.passed}/${tally.total} passed (threshold ${threshold})`,
            tokensLine('tokens', usage),
          ].join('\n')
      code = tally.passed >= threshold ? 0 : 1
    } catch (error) {
      if (!(error instanceof EvalRefused)) throw error
      out = process.stderr
      text = error.message
      code = 2
    }
    // A pipe is written asynchronously: exiting before the write lands would cut the output short.
    out.write(`${text}\n`, () => process.exit(code))
  },
})

function importCopyLine(result: ImportCopyResult, verbose: boolean): string {
  const head = `${result.ok ? 'PASS' : 'FAIL'} ${result.id} ${result.title}${result.reasons.length > 0 ? `: ${result.reasons.join('; ')}` : ''}`
  return verbose ? `${head}\n  outcome: ${result.outcome}` : head
}

const SCORED = ['usable', 'seo_ok', 'on_brief'] as const

/** Each metric besides grounded over every case run of every run: how many passed of how many it was graded on. */
function importCopyScores(
  reports: readonly ImportCopyReport[],
): Record<(typeof SCORED)[number], { passed: number; total: number }> {
  const graded = reports.flatMap((r) => r.results)
  return Object.fromEntries(
    SCORED.map((m) => [
      m,
      {
        passed: graded.filter((r) => r.metrics[m] === true).length,
        total: graded.filter((r) => r.metrics[m] !== undefined).length,
      },
    ]),
  ) as Record<(typeof SCORED)[number], { passed: number; total: number }>
}

const importCopyCommand = defineCommand({
  meta: {
    name: 'import-copy',
    description: `Run the import's AI copy pass on its ${IMPORT_COPY_CASES.length} cases with the project's AI provider, on a throwaway store`,
  },
  args: {
    only: { type: 'string', description: 'Run only these case ids, comma-separated' },
    threshold: {
      type: 'string',
      description: 'How many must be grounded for exit 0 (default every case run)',
    },
    runs: {
      type: 'string',
      description:
        'Run the cases this many times, each on a fresh store, and judge each case by majority (default 1)',
    },
    json: { type: 'boolean', description: 'Print the tally and results as JSON', default: false },
    verbose: {
      type: 'boolean',
      description: 'Print each case’s outcome and the copy the model wrote',
      default: false,
    },
  },
  async run({ args }) {
    let code: number
    let out: NodeJS.WriteStream
    let text: string
    try {
      const runs = runsOf(args.runs)
      if (runs === undefined) throw new EvalRefused('--runs takes a whole number of at least 1')
      const only =
        typeof args.only === 'string'
          ? args.only
              .split(',')
              .map((id) => id.trim())
              .filter((id) => id !== '')
          : undefined
      const unknown = (only ?? []).filter((id) => !IMPORT_COPY_CASES.some((c) => c.id === id))
      if (unknown.length > 0) {
        throw new EvalRefused(
          `no import-copy case ${unknown.join(', ')}: the cases are ${IMPORT_COPY_CASES.map((c) => c.id).join(', ')}`,
        )
      }
      const total = only?.length ?? IMPORT_COPY_CASES.length
      const threshold =
        typeof args.threshold === 'string' && args.threshold !== '' ? Number(args.threshold) : total
      if (!Number.isInteger(threshold) || threshold < 0) {
        throw new EvalRefused('--threshold takes a whole number')
      }
      const project = await loadProject()
      if (project.config.commerce.ai.provider === 'none')
        throw new EvalRefused('no AI provider: set ai in nymbal.config.ts')
      const reports: ImportCopyReport[] = []
      for (let run = 1; run <= runs; run += 1) {
        // A fresh store each run: copy saved in an earlier run would be skipped.
        const report = await onThrowawayStore(project, async (app) => {
          await importCopyStore(app)
          return runImportCopyEval(app, only === undefined ? {} : { only })
        })
        reports.push(report)
        if (!args.json) {
          if (runs > 1) process.stdout.write(`run ${run}/${runs}\n`)
          for (const result of report.results) {
            process.stdout.write(`${importCopyLine(result, args.verbose)}\n`)
          }
          if (runs > 1) {
            process.stdout.write(`${tokensLine(`tokens run ${run}/${runs}`, report.usage)}\n`)
          }
        }
      }
      const tally = tallyGolden(reports)
      const usage = totalOf(reports.map((r) => r.usage))
      const scores = importCopyScores(reports)
      out = process.stdout
      text = args.json
        ? JSON.stringify(
            {
              runs: tally.runs,
              passed: tally.passed,
              total: tally.total,
              threshold,
              scores,
              usage,
              models: [...new Set(reports.flatMap((r) => r.models))],
              results: caseResults(reports, tally),
              reports,
            },
            null,
            2,
          )
        : [
            ...(runs > 1
              ? tally.questions.map((q) => `tally ${q.id} ${q.passed}/${tally.runs}`)
              : []),
            `import-copy eval: ${tally.passed}/${tally.total} grounded (threshold ${threshold})`,
            SCORED.map((m) => `${m} ${scores[m].passed}/${scores[m].total}`).join(', '),
            tokensLine('tokens', usage),
          ].join('\n')
      code = tally.passed >= threshold ? 0 : 1
    } catch (error) {
      if (!(error instanceof EvalRefused)) throw error
      out = process.stderr
      text = error.message
      code = 2
    }
    // A pipe is written asynchronously: exiting before the write lands would cut the output short.
    out.write(`${text}\n`, () => process.exit(code))
  },
})

function nightShiftLine(result: GuidanceEvalResult, verbose: boolean): string {
  const head = result.ok
    ? `PASS ${result.id} ${result.title}`
    : `FAIL ${result.id} ${result.title}: ${result.reasons.join('; ')}`
  return verbose ? `${head}\n  outcome: ${result.outcome.replaceAll('\n', '\n  ')}` : head
}

/** A store of its own for each case: the routes attached as tools, its files removed when the eval stops it. */
function caseStores(project: LoadedConfig): () => Promise<NymbalApp> {
  return async () => {
    const { app, config, close } = await openThrowawayStore(project)
    try {
      const ai = app.adapters.ai
      if (ai !== null && !ai.capabilities().includes('tools')) {
        throw new EvalRefused(
          `the ai provider ${ai.providerName} cannot call tools: its capabilities lack tools`,
        )
      }
      await attachTools(app, config)
    } catch (error) {
      await close()
      throw error
    }
    return Object.assign(Object.create(app) as NymbalApp, { stop: close })
  }
}

const nightShiftCommand = defineCommand({
  meta: {
    name: 'night-shift',
    description: `Run the night shift's guidance pass on its ${GUIDANCE_CASES.length} cases with the project's AI provider, each on a throwaway store`,
  },
  args: {
    only: { type: 'string', description: 'Run only these case ids, comma-separated' },
    threshold: {
      type: 'string',
      description: 'How many must pass for exit 0 (default every case run)',
    },
    runs: {
      type: 'string',
      description:
        'Run the cases this many times, each on fresh stores, and judge each case by majority (default 1)',
    },
    json: { type: 'boolean', description: 'Print the tally and results as JSON', default: false },
    verbose: {
      type: 'boolean',
      description: 'Print each case’s guidance, or why it was withheld',
      default: false,
    },
  },
  async run({ args }) {
    let code: number
    let out: NodeJS.WriteStream
    let text: string
    try {
      const runs = runsOf(args.runs)
      if (runs === undefined) throw new EvalRefused('--runs takes a whole number of at least 1')
      const only =
        typeof args.only === 'string'
          ? args.only
              .split(',')
              .map((id) => id.trim())
              .filter((id) => id !== '')
          : undefined
      const unknown = (only ?? []).filter((id) => !GUIDANCE_CASES.some((c) => c.id === id))
      if (unknown.length > 0) {
        throw new EvalRefused(
          `no night-shift case ${unknown.join(', ')}: the cases are ${GUIDANCE_CASES.map((c) => c.id).join(', ')}`,
        )
      }
      const total = only?.length ?? GUIDANCE_CASES.length
      const threshold =
        typeof args.threshold === 'string' && args.threshold !== '' ? Number(args.threshold) : total
      if (!Number.isInteger(threshold) || threshold < 0) {
        throw new EvalRefused('--threshold takes a whole number')
      }
      const project = await loadProject()
      if (project.config.commerce.ai.provider === 'none')
        throw new EvalRefused('no AI provider: set ai in nymbal.config.ts')
      const reports: GuidanceEvalReport[] = []
      for (let run = 1; run <= runs; run += 1) {
        const report = await runGuidanceEval(caseStores(project), {
          ...(only !== undefined && { only }),
        })
        reports.push(report)
        if (!args.json) {
          if (runs > 1) process.stdout.write(`run ${run}/${runs}\n`)
          for (const result of report.results) {
            process.stdout.write(`${nightShiftLine(result, args.verbose)}\n`)
          }
          if (runs > 1) {
            process.stdout.write(`${tokensLine(`tokens run ${run}/${runs}`, report.usage)}\n`)
          }
        }
      }
      const tally = tallyGolden(reports)
      const usage = totalOf(reports.map((r) => r.usage))
      out = process.stdout
      text = args.json
        ? JSON.stringify(
            {
              runs: tally.runs,
              passed: tally.passed,
              total: tally.total,
              threshold,
              usage,
              models: [...new Set(reports.flatMap((r) => r.models))],
              results: caseResults(reports, tally),
            },
            null,
            2,
          )
        : [
            ...(runs > 1
              ? tally.questions.map((q) => `tally ${q.id} ${q.passed}/${tally.runs}`)
              : []),
            `night-shift eval: ${tally.passed}/${tally.total} passed (threshold ${threshold})`,
            tokensLine('tokens', usage),
          ].join('\n')
      code = tally.passed >= threshold ? 0 : 1
    } catch (error) {
      if (!(error instanceof EvalRefused)) throw error
      out = process.stderr
      text = error.message
      code = 2
    }
    // A pipe is written asynchronously: exiting before the write lands would cut the output short.
    out.write(`${text}\n`, () => process.exit(code))
  },
})

export const evalCommand = defineCommand({
  meta: {
    name: 'eval',
    description: 'Score a store feature against its golden questions or cases',
  },
  subCommands: {
    assistant: assistantCommand,
    content: contentCommand,
    'import-copy': importCopyCommand,
    'night-shift': nightShiftCommand,
  },
})
