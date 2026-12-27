import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { cliEnv, MIGRATIONS_ROOT, runCli, type CliRun } from '../../../../tests/support/doctor.js'
import {
  fixture,
  startWooCommerceServer,
  type WooCommerceServer,
} from '../../../../tests/support/woocommerce-server.js'

// What `nymbal import` prints of the store's log: a first run, a delta and a rollback, each the built CLI in a process
// of its own (`pnpm build` first), since the logger writes from a worker thread straight to the terminal.

/** A log entry below warn, pretty (`[12:00:00.000] DEBUG: …`) or JSON (`"level":20`). */
const CHATTER = /\]\s*(TRACE|DEBUG|INFO)\b|"level"\s*:\s*(10|20|30)\b/

let woo: WooCommerceServer
const dirs: string[] = []

beforeAll(async () => {
  woo = await startWooCommerceServer({
    imagesPerProduct: 0,
    customers: fixture('customers'),
    orders: fixture('orders'),
  })
})
afterAll(async () => {
  await woo?.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function project(): string {
  const dir = mkdtempSync(join(tmpdir(), 'import-quiet-'))
  dirs.push(dir)
  const native = { provider: 'native' }
  const config = {
    store: { name: 'import-quiet', currency: 'GBP', locale: 'en-GB', timezone: 'Europe/London' },
    template: 'astro',
    infrastructure: {
      commandStore: 'sqlite',
      documentStore: { provider: 'in-memory' },
      eventBus: { provider: 'in-process' },
    },
    security: { adapter: 'middleware' },
    commerce: {
      payments: native,
      email: { provider: 'native', config: { transport: 'console' } },
      reviews: native,
      search: native,
      analytics: native,
      shipping: native,
      tax: native,
      ai: { provider: 'none' },
    },
    http: { adapter: 'fastify', port: 3999, host: '127.0.0.1' },
    deployment: { strategy: 'standard' },
  }
  writeFileSync(join(dir, 'nymbal.config.ts'), `export default ${JSON.stringify(config)}\n`)
  symlinkSync(MIGRATIONS_ROOT, join(dir, 'migrations'), 'dir')
  return dir
}

const SOURCE = () => [
  ...['import', '--source', 'woocommerce', '--url', woo.url, '--key', 'k', '--secret', 's'],
  '--no-ai',
]
const COMMANDS = {
  'a first import': () => SOURCE(),
  'a delta': () => [...SOURCE(), '--since', 'last'],
  'a rollback': () => ['import', '--rollback', '--yes'],
}
type Command = keyof typeof COMMANDS

/** The commands one after another on one new store: how many log lines below warn each printed. */
async function chatterOf(logLevel: string | undefined): Promise<Partial<Record<Command, number>>> {
  const dir = project()
  const env = cliEnv({
    NYMBAL_SQLITE_PATH: join(dir, 'nymbal.db'),
    NODE_ENV: undefined,
    LOG_LEVEL: logLevel,
  })
  const run = async (args: string[]): Promise<CliRun> => {
    const done = await runCli(args, { cwd: dir, env, timeoutMs: 120_000 })
    expect(done.code, done.out.slice(-3000)).toBe(0)
    return done
  }
  await run(['migrate'])
  const counts: Partial<Record<Command, number>> = {}
  for (const [name, args] of Object.entries(COMMANDS)) {
    // A delta logs through the first import's logger, so its debug run proves nothing more.
    if (logLevel !== undefined && name === 'a delta') continue
    const { out } = await run(args())
    expect(out).toMatch(/Import complete|Rollback complete/)
    counts[name as Command] = out.split('\n').filter((line) => CHATTER.test(line)).length
  }
  return counts
}

describe('AC-20: the store’s log during an import', () => {
  // Kills: an app built with no logger, whose thousands of debug lines bury what the import says. The second half
  // keeps the first honest: were the lines to change shape, it would count none.
  it('AC-20: with LOG_LEVEL unset a first import, a delta and a rollback print no debug or info line; with LOG_LEVEL=debug a first import and a rollback print some', async () => {
    const quiet = await chatterOf(undefined)
    const verbose = await chatterOf('debug')

    expect(quiet).toEqual({ 'a first import': 0, 'a delta': 0, 'a rollback': 0 })
    for (const [name, n] of Object.entries(verbose)) {
      expect(n, name).toBeGreaterThan(quiet[name as Command]!)
    }
  }, 240_000)
})
