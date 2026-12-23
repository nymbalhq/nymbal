import { once } from 'node:events'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { installLine } from '@nymbalhq/platform'
import { storefrontClient } from '../../../proof-kit/tests/fixtures/storefront-client.js'
import {
  cliEnv,
  freePort,
  runCli,
  startDev,
  type DevRun,
} from '../../../../tests/support/doctor.js'
import { workspace } from '../../../../tests/support/project.js'
import { storeConfig, storeProject } from '../../../../tests/support/start.js'

// `nymbal dev --mailpit` from the outside, on the built CLI (`pnpm build` first), with a `docker` on PATH that only
// records its arguments. The Mailpit is a stand-in in this process that answers the address the CLI asks.

const SMTP = '@nymbalhq/email-smtp'
const STORE_URL = 'http://localhost:4321'

let cleanup: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn()
  cleanup = []
})

interface Shop {
  dir: string
  env: NodeJS.ProcessEnv
  /** Each `docker` call so far, as the words after `docker`. */
  dockerCalls(): string[]
}

async function shop(opts: { url?: string; smtp?: boolean; uiPort?: number } = {}): Promise<Shop> {
  const base = storeConfig()
  const project = storeProject(
    {
      ...base,
      store: { ...(base['store'] as object), ...(opts.url !== undefined && { url: opts.url }) },
    },
    opts.smtp === false ? {} : workspace(SMTP),
  )
  cleanup.push(() => project.remove())
  const bin = join(project.dir, 'stub-bin')
  const calls = join(project.dir, 'docker-calls')
  mkdirSync(bin)
  writeFileSync(join(bin, 'docker'), `#!/bin/sh\necho "$*" >> '${calls}'\n`)
  chmodSync(join(bin, 'docker'), 0o755)
  return {
    dir: project.dir,
    env: cliEnv({
      PATH: `${bin}:${process.env['PATH']}`,
      NYMBAL_SQLITE_PATH: join(project.dir, 'nymbal.db'),
      NYMBAL_MAILPIT_SMTP_PORT: String(await freePort()),
      NYMBAL_MAILPIT_UI_PORT: String(opts.uiPort ?? (await freePort())),
    }),
    dockerCalls: () => (existsSync(calls) ? readFileSync(calls, 'utf8').trimEnd().split('\n') : []),
  }
}

/** Answers as Mailpit's API does once `up()`; a page of its own before that, as another dev server would. */
async function mailpitStandIn(up: () => boolean): Promise<number> {
  const server = createServer((_, res) => {
    if (up()) res.setHeader('content-type', 'application/json').end('{"MessageRelay":{}}')
    else res.setHeader('content-type', 'text/html').end('<!doctype html>')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  cleanup.push(() => {
    server.closeAllConnections()
    server.close()
  })
  return (server.address() as { port: number }).port
}

async function start(store: Shop, args: string[]): Promise<DevRun> {
  const run = await startDev(['--no-seed', ...args], { cwd: store.dir, env: store.env })
  cleanup.push(() => run.stop())
  return run
}

async function interrupt(run: DevRun): Promise<number | null> {
  const exited = once(run.child, 'exit') as Promise<[number | null]>
  run.child.kill('SIGINT')
  return (await exited)[0]
}

const refusal = async (store: Shop) =>
  runCli(['dev', '--api-only', '--mailpit', '--port', String(await freePort())], {
    cwd: store.dir,
    env: store.env,
    timeoutMs: 20_000,
  })
const databases = (dir: string) => readdirSync(dir).filter((name) => name.includes('.db'))

describe('nymbal dev --mailpit refuses before it starts anything', () => {
  it(`AC-5: without ${SMTP}, it exits 1 with one line holding the install command, no docker call and no database`, async () => {
    const store = await shop({ url: STORE_URL, smtp: false })
    const run = await refusal(store)

    expect(run.code, run.out).toBe(1)
    expect(run.stderr.trim().split('\n'), run.out).toHaveLength(1)
    expect(run.stderr).toContain(installLine([SMTP], store.env, store.dir))
    expect(store.dockerCalls()).toEqual([])
    expect(databases(store.dir)).toEqual([])
  }, 60_000)

  it('AC-6: with no store.url, it exits 1 with one line saying the mailed links need it, no docker call and no database', async () => {
    const store = await shop()
    const run = await refusal(store)

    expect(run.code, run.out).toBe(1)
    expect(run.stderr.trim().split('\n'), run.out).toHaveLength(1)
    expect(run.stderr).toMatch(/needs store\.url .*links/)
    expect(store.dockerCalls()).toEqual([])
    expect(databases(store.dir)).toEqual([])
  }, 60_000)
})

describe('nymbal dev without --mailpit', () => {
  it('AC-8: it never calls docker, mail stays on native, and a sign-up is signed in at once', async () => {
    const store = await shop({ url: STORE_URL })
    const run = await start(store, [])
    const answer = await storefrontClient(run.base).call<{ accessToken: string }>(
      'POST',
      '/api/auth/register',
      { email: 'plain@example.com', password: 'password123' },
    )

    expect(answer.status, run.output()).toBe(201)
    expect(answer.body.data?.accessToken.split('.')).toHaveLength(3)
    expect(run.output()).toMatch(/^ {2}email +native /m)
    expect(run.output()).not.toMatch(/^ {2}mail /m)
    expect(await interrupt(run)).toBe(0)
    expect(store.dockerCalls()).toEqual([])
  }, 90_000)
})

describe('AC-9: nymbal dev --mailpit stops only what it started', () => {
  it('AC-9: a container it started is stopped once, on SIGINT', async () => {
    let store: Shop | undefined
    // Not a Mailpit until the container is asked for: what answers before that is not taken for one.
    const uiPort = await mailpitStandIn(() => (store?.dockerCalls().length ?? 0) > 0)
    store = await shop({ url: STORE_URL, uiPort })
    const run = await start(store, ['--mailpit'])
    const whileUp = store.dockerCalls()

    expect(whileUp.map((call) => call.split(' ')[0])).toEqual(['run'])
    expect(await interrupt(run), run.output()).toBe(0)
    expect(store.dockerCalls()).toEqual([...whileUp, 'stop nymbal-dev-mailpit'])
  }, 90_000)

  it('AC-9: a container it started is stopped when the store then fails to start', async () => {
    let store: Shop | undefined
    const uiPort = await mailpitStandIn(() => (store?.dockerCalls().length ?? 0) > 0)
    store = await shop({ url: STORE_URL, uiPort })
    // `native` payments are refused in production, after Mailpit is up.
    store.env['NODE_ENV'] = 'production'
    const run = await refusal(store)

    expect(run.code, run.out).toBe(1)
    expect(store.dockerCalls().map((call) => call.split(' ')[0])).toEqual(['run', 'stop'])
  }, 60_000)

  it('AC-9: a Mailpit that was already there is left running, for a store whose own email adapter is custom too', async () => {
    const uiPort = await mailpitStandIn(() => true)
    const store = await shop({ url: STORE_URL, uiPort })
    const file = join(store.dir, 'nymbal.config.ts')
    const config = readFileSync(file, 'utf8').replace(
      /"email": \{\s*"provider": "native",\s*"config": \{[^}]*\}\s*\}/,
      '"email": { "provider": "custom" }',
    )
    writeFileSync(file, `${config}\nexport const adapters = { email: { providerName: 'own' } }\n`)
    const run = await start(store, ['--mailpit'])

    expect(run.output()).toMatch(/not through email\.provider 'custom'/)
    expect(run.output()).toMatch(/^ {2}email +smtp /m)
    expect(await interrupt(run), run.output()).toBe(0)
    expect(store.dockerCalls()).toEqual([])
  }, 90_000)
})
