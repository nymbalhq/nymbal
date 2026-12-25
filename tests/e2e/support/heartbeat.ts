import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createCommandStore, rawClients } from '@nymbalhq/platform'
import { API_URL } from './csrf'
import { apiStoreEnv } from './order-keys'

// The heartbeat as the journeys need it: one `nymbal heartbeat` of the custom store, as its cron would make it, into
// the running API's own database; and, on a store whose heartbeat is off, a run and a notification written into that
// database as a cron run and the notifier would leave them (its own connection, as insights.ts writes an insight).

const REPO = fileURLToPath(new URL('../../../', import.meta.url))
const CLI = join(REPO, 'packages', 'cli', 'bin', 'nymbal.mjs')
const CUSTOM_STORE_DIR = join(REPO, 'tests', 'e2e', 'fixtures', 'custom-providers')
const RUN_TIMEOUT_MS = 90_000

/** One run of the custom store's heartbeat against the API and the storefront under test, to its exit. */
export function runHeartbeat(storefrontUrl: string): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [CLI, 'heartbeat'],
      {
        cwd: CUSTOM_STORE_DIR,
        env: {
          ...process.env,
          ...apiStoreEnv(),
          NYMBAL_STOREFRONT_URL: storefrontUrl,
          NYMBAL_E2E_HEARTBEAT_API_URL: API_URL,
        },
        timeout: RUN_TIMEOUT_MS,
      },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === 'number' ? error.code : -1
        resolve({ code, output: `exit ${code}\n${stdout}${stderr}` })
      },
    )
  })
}

type StoreConfig = Parameters<typeof createCommandStore>[0]
const configFor = (commandStore: 'sqlite' | 'postgres'): StoreConfig =>
  ({ infrastructure: { commandStore } }) as unknown as StoreConfig

/** One row into `table` of the running API's database; a `Date` as each dialect keeps it. */
async function insertRow(table: string, row: Record<string, unknown>): Promise<void> {
  const env = apiStoreEnv()
  const store =
    env.NYMBAL_COMMAND_STORE === 'postgres'
      ? createCommandStore(configFor('postgres'), { postgresUrl: env.DATABASE_URL ?? '' })
      : createCommandStore(configFor('sqlite'), { sqlitePath: env.NYMBAL_SQLITE_PATH ?? '' })
  const columns = Object.keys(row)
  const values = Object.values(row)
  try {
    const clients = rawClients(store)
    if (clients.kind === 'postgres') {
      const placeholders = columns.map((_, i) => `$${i + 1}`).join(', ')
      await clients.pool.query(
        `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders})`,
        values,
      )
    } else {
      const placeholders = columns.map(() => '?').join(', ')
      clients.raw
        .prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders})`)
        .run(...values.map((value) => (value instanceof Date ? value.toISOString() : value)))
    }
  } finally {
    await store.close()
  }
}

/** A failed store check, recorded now; its id. */
export async function seedHeartbeatRun(detail: string): Promise<string> {
  const id = randomUUID()
  await insertRow('heartbeat_runs', {
    id,
    check_name: 'store',
    status: 'failed',
    step: 'checkout',
    detail,
    started_at: new Date(),
    duration_ms: 1234,
  })
  return id
}

/**
 * A notification that reached nobody, raised now under `title`. It has no `failed_at`, so the store's own night does
 * not count it as a failure of the last day.
 */
export async function seedFailedNotification(title: string, lastError: string): Promise<void> {
  const now = new Date()
  await insertRow('notifications', {
    id: randomUUID(),
    key: `heartbeat.e2e-${randomUUID().slice(0, 8)}`,
    state: 'firing',
    severity: 'critical',
    title,
    summary: 'The store check failed',
    source: 'heartbeat',
    occurred_at: now,
    created_at: now,
    status: 'failed',
    channels: JSON.stringify({ webhook: 'refused' }),
    attempts: 1,
    last_error: lastError,
  })
}
