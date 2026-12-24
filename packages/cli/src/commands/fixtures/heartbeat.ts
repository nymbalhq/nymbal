import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import {
  CLI_BIN,
  cliEnv,
  freePort,
  migratedSqlite,
  runCli,
  stripAnsi,
  type CliRun,
} from '../../../../../tests/support/doctor.js'
import { NOTIFICATIONS_SECRET_ENV } from '../../../../../tests/support/notification-receiver.js'
import { storeConfig, storeProject, type StoreProject } from '../../../../../tests/support/start.js'
import { openRaw } from '../../../../platform/tests/support/raw.js'

// What the script tests of `nymbal heartbeat` share when they read what a run told somebody: a store that takes the
// heartbeat's order (`nymbal dev --api-only`, spawned), projects whose config differs in what a case needs, and one
// run of the built CLI, as cron makes it, on a database of the case's own. The store's own server never sees that
// database, so only the run delivers from it. Rows are read back on a connection of the test's.

export const STRIPE_SECRET = 'sk_test_heartbeat_told'
/** The secret Stripe signs its webhooks to the store with. */
export const STRIPE_WEBHOOK_SECRET = 'whsec_heartbeat_stripe'
/** The secret pushes are signed with, unless a case leaves it out. */
export const PUSH_SECRET = 'whsec_heartbeat_told'

const EMAIL = `heartbeat-${randomUUID().slice(0, 8)}@shop.example`
const ADDRESS = {
  firstName: 'Heartbeat',
  lastName: 'Check',
  addressLine1: '9 Monitor Row',
  city: 'London',
  region: 'England',
  postalCode: 'E1 6AN',
  country: 'GB',
}

export interface HeartbeatOptions {
  /** The store's API; the default is the port the config names. */
  apiUrl?: string
  /** The two ids of a saved card; absent, the card check does not run. */
  card?: { customer: string; paymentMethod: string }
  /** More of the heartbeat block. */
  heartbeat?: Record<string, unknown>
  notifications?: Record<string, unknown>
  payments?: Record<string, unknown>
  email?: Record<string, unknown>
  infrastructure?: Record<string, unknown>
}

/** A store's raw config with the heartbeat on and its API on `port`. */
export function heartbeatConfig(port: number, options: HeartbeatOptions = {}) {
  const config = storeConfig(options.infrastructure)
  return {
    ...config,
    security: {
      ...(config['security'] as Record<string, unknown>),
      rateLimit: { '/api/checkout': { requests: 1000, window: '1m', action: 'block' } },
    },
    commerce: {
      ...(config['commerce'] as Record<string, unknown>),
      ...(options.payments !== undefined && { payments: options.payments }),
      ...(options.email !== undefined && { email: options.email }),
      ...(options.notifications !== undefined && { notifications: options.notifications }),
    },
    http: { adapter: 'fastify', port, host: '127.0.0.1' },
    features: { heartbeat: true },
    heartbeat: {
      store: { email: EMAIL, address: ADDRESS },
      ...(options.apiUrl !== undefined && { apiUrl: options.apiUrl }),
      ...(options.card !== undefined && { card: options.card }),
      ...options.heartbeat,
    },
  }
}

/** Stripe payments pointed at `port` on this machine: the offline fake, or a port that never answers. */
export const stripeAt = (port: number, secretKey: string | undefined = STRIPE_SECRET) => ({
  provider: 'stripe',
  config: {
    ...(secretKey !== undefined && { secretKey }),
    webhookSecret: STRIPE_WEBHOOK_SECRET,
    host: '127.0.0.1',
    port,
    protocol: 'http',
  },
})

export interface HeartbeatStore {
  port: number
  /** Its project, and the SQLite file it serves from. */
  project: StoreProject
  db: string
  output(): string
  stop(): Promise<void>
}

/**
 * The store the checks go to, up and answering, on native commerce unless `options` says otherwise (`installed` holds
 * the packages it names); its project is one of `projects`, which the caller removes.
 */
export async function startHeartbeatStore(
  projects: StoreProject[],
  options: HeartbeatOptions = {},
  installed: Record<string, string> = {},
): Promise<HeartbeatStore> {
  const port = await freePort()
  const project = storeProject(heartbeatConfig(port, options), installed)
  projects.push(project)
  const db = join(project.dir, 'nymbal.db')
  const child = spawn(process.execPath, [CLI_BIN, 'dev', '--api-only', '--port', String(port)], {
    cwd: project.dir,
    env: cliEnv({ NYMBAL_SQLITE_PATH: db }),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  child.stdout?.on('data', (b: Buffer) => (out += b.toString()))
  child.stderr?.on('data', (b: Buffer) => (out += b.toString()))
  let gone = false
  const exited = new Promise<void>((resolve) =>
    child.once('exit', () => {
      gone = true
      resolve()
    }),
  )
  const stop = async () => {
    if (!gone) child.kill('SIGKILL')
    await exited
  }
  const deadline = Date.now() + 90_000
  for (;;) {
    const up = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) })
      .then((r) => r.ok)
      .catch(() => false)
    if (up) return { port, project, db, output: () => stripAnsi(out), stop }
    if (gone || Date.now() > deadline) {
      await stop()
      throw new Error(`the heartbeat's store did not come up:\n${stripAnsi(out).slice(-3000)}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
}

/** A migrated, empty database for the runs of one case, in its project. */
export async function ownDatabase(project: StoreProject): Promise<string> {
  const path = join(project.dir, `runs-${randomUUID().slice(0, 8)}.db`)
  await migratedSqlite(path)
  return path
}

/** The environment of a run on the SQLite file at `db`; no key or secret of this shell's reaches it. */
export const runEnv = (db: string | undefined, extra: Record<string, string | undefined> = {}) =>
  cliEnv({
    NYMBAL_SQLITE_PATH: db,
    NODE_ENV: undefined,
    STRIPE_SECRET_KEY: undefined,
    RESEND_API_KEY: undefined,
    [NOTIFICATIONS_SECRET_ENV]: undefined,
    ...extra,
  })

/** One `nymbal heartbeat` of the built CLI in the project, to its exit. */
export const heartbeatRun = (
  project: StoreProject,
  env: NodeJS.ProcessEnv,
  timeoutMs = 60_000,
): Promise<CliRun> => runCli(['heartbeat'], { cwd: project.dir, env, timeoutMs })

/** The same, still running: what it has printed so far, and how to end it. */
export function spawnHeartbeat(project: StoreProject, env: NodeJS.ProcessEnv) {
  const child: ChildProcess = spawn(process.execPath, [CLI_BIN, 'heartbeat'], {
    cwd: project.dir,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  child.stdout?.on('data', (b: Buffer) => (out += b.toString()))
  child.stderr?.on('data', (b: Buffer) => (out += b.toString()))
  const exited = new Promise<number | null>((resolve) => child.once('exit', resolve))
  return {
    /** Its exit code; null when a signal ended it. */
    exited,
    output: () => stripAnsi(out),
    running: () => child.exitCode === null && child.signalCode === null,
    async stop() {
      child.kill('SIGKILL')
      await exited
    },
  }
}

/** The heartbeat's own lines on one stream, in order. */
export const heartbeatLines = (text: string): string[] =>
  stripAnsi(text)
    .split('\n')
    .filter((line) => line.startsWith('heartbeat: '))

/** Everything a run said, for an assertion's message. */
export const said = (run: CliRun): string =>
  `exit ${run.code}\n--- stdout\n${stripAnsi(run.stdout)}\n--- stderr\n${stripAnsi(run.stderr)}`

/** Rows of a run's database, on a connection of the test's own. */
export const rowsIn = <T>(db: string, sql: string): Promise<T[]> =>
  openRaw('sqlite', db).rows<T>(sql)

/** The check and status of every recorded run, oldest first. */
export async function recordedRuns(db: string): Promise<string[]> {
  const rows = await rowsIn<{ check_name: string; status: string }>(
    db,
    'SELECT check_name, status FROM heartbeat_runs ORDER BY id',
  )
  return rows.map((r) => `${r.check_name} ${r.status}`)
}
