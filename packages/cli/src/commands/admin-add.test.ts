import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { adminGate, storedAdmins } from '../../../platform/tests/support/admins.js'
import { createKernel } from '../../../platform/tests/support/kernel.js'
import {
  delivered,
  login,
  refresh,
  type OpenStore,
  type PasswordStore,
} from '../../../platform/tests/support/password-reset.js'
import { openVerificationStore, signedUp } from '../../../platform/tests/support/verification.js'
import { cliEnv, runCli, type CliRun } from '../../../../tests/support/doctor.js'
import { workspace } from '../../../../tests/support/project.js'
import { fakeSmtpServer, type FakeSmtpServer } from '../../../../tests/support/smtp-server.js'
import { storeConfig, storeProject, type StoreProject } from '../../../../tests/support/start.js'
import { tableSnapshot } from '../../../../tests/support/store-tables.js'
import { runInProcess } from './fixtures/in-process.js'

// `nymbal admin add <email>`: the first admin of a store without demo data, and the way back into a locked-out one. The
// project's mail goes by SMTP to a server in this process, so a mail the command sends arrives there; the same database
// is then served, its mail captured, so one the command leaves in the event log is seen too. The first run goes through
// the built CLI (`pnpm build` first), the others in this process.

const DEV_PASSWORD = 'nymbal-admin-dev'

let smtp: FakeSmtpServer
const projects: StoreProject[] = []

beforeAll(async () => {
  smtp = await fakeSmtpServer()
})

afterAll(async () => {
  await smtp?.close()
  for (const p of projects.splice(0)) p.remove()
})

interface Store {
  dir: string
  dbPath: string
}

/** A migrated store with no customers, its URL set and its mail delivered. */
async function emptyStore(): Promise<Store> {
  const config = storeConfig()
  const project = storeProject(
    {
      ...config,
      store: { ...(config['store'] as Record<string, unknown>), url: 'https://shop.test' },
      commerce: {
        ...(config['commerce'] as Record<string, unknown>),
        email: {
          provider: 'smtp',
          config: {
            from: 'shop@admins.test',
            smtp: { host: '127.0.0.1', port: smtp.port, secure: false },
          },
        },
      },
    },
    workspace('@nymbalhq/email-smtp'),
  )
  projects.push(project)
  const store = { dir: project.dir, dbPath: join(project.dir, 'nymbal.db') }
  const migrated = await runInProcess(['migrate'], { cwd: store.dir, env: envOf(store, {}) })
  expect(migrated.code, migrated.out.slice(-2000)).toBe(0)
  return store
}

/** The command's environment: the store's database, no admin password unless `extra` has one. */
const envOf = (store: Store, extra: Record<string, string | undefined>): NodeJS.ProcessEnv =>
  cliEnv({
    NYMBAL_SQLITE_PATH: store.dbPath,
    NYMBAL_ADMIN_PASSWORD: undefined,
    NYMBAL_PUBLIC_URL: undefined,
    ...extra,
  })

const adminAdd = (
  store: Store,
  email: string,
  env: Record<string, string | undefined>,
  run: typeof runInProcess = runInProcess,
): Promise<CliRun> => run(['admin', 'add', email], { cwd: store.dir, env: envOf(store, env) })

/** Serves the store's database, delivering whatever its event log still holds, for as long as `use` takes. */
async function served<T>(store: Store, use: (s: PasswordStore) => Promise<T>): Promise<T> {
  const open: OpenStore = (opts) =>
    createKernel({ dialect: 'sqlite', sqlitePath: store.dbPath, ...opts })
  const s = await openVerificationStore(open)
  try {
    await delivered(s)
    return await use(s)
  } finally {
    await s.close()
  }
}

/** What `password` opens at `email`: the sign-in's status and, once signed in, the admin's own gate. */
async function opens(s: PasswordStore, email: string, password: string): Promise<number[]> {
  const answer = await login(s, email, password)
  const token = answer.body.data?.accessToken
  return token === undefined ? [answer.status] : [answer.status, await adminGate(s, token)]
}

describe('nymbal admin add', () => {
  // Defect: a live store without demo data cannot get its first admin, or a locked-out one cannot get back in.
  it('AC-6: on a store with no customers it makes an admin who signs in with NYMBAL_ADMIN_PASSWORD; run again it replaces the password and ends the sessions; a sign-up never confirmed signs in after it; no mail is sent', async () => {
    const store = await emptyStore()
    const email = `owner-${randomUUID().slice(0, 8)}@shop.example`
    const [first, second, third] = ['first', 'second', 'third'].map((p) => `${p}-${randomUUID()}`)

    const made = await adminAdd(store, email, { NYMBAL_ADMIN_PASSWORD: first }, runCli)
    expect(made.code, made.out.slice(-2000)).toBe(0)
    const before = await served(store, async (s) => {
      expect(await opens(s, email, first!)).toEqual([200, 200])
      expect((await storedAdmins(s)).map((a) => a.email)).toEqual([email])
      expect(s.mail.attempts, 'mail the command left to send').toEqual([])
      const session = (await login(s, email, first!)).refreshCookie!
      const pending = await signedUp(s, 'pending')
      expect(await opens(s, pending.email, pending.password)).toEqual([401])
      return { session, pending }
    })

    const again = await adminAdd(store, email, { NYMBAL_ADMIN_PASSWORD: second })
    expect(again.code, again.out.slice(-2000)).toBe(0)
    const vouched = await adminAdd(store, before.pending.email, { NYMBAL_ADMIN_PASSWORD: third })
    expect(vouched.code, vouched.out.slice(-2000)).toBe(0)

    await served(store, async (s) => {
      expect({
        oldPassword: await opens(s, email, first!),
        oldSession: (await refresh(s, before.session)).status,
        newPassword: await opens(s, email, second!),
        confirmedByTheOperator: await opens(s, before.pending.email, third!),
      }).toEqual({
        oldPassword: [401],
        oldSession: 401,
        newPassword: [200, 200],
        confirmedByTheOperator: [200, 200],
      })
      expect((await storedAdmins(s)).length).toBe(2)
      expect(s.mail.attempts, 'mail the command left to send').toEqual([])
    })
    expect(smtp.recipients.flat(), 'mail the command sent').toEqual([])
  }, 180_000)

  // Defect: a live store gets an admin anyone can sign in as, or a refusal leaves a row behind.
  it('AC-6: with the password unset, blank, shorter than 8 characters, or the published development one on a live store it exits 1 naming NYMBAL_ADMIN_PASSWORD and writes nothing; the same live store then takes a password of its own', async () => {
    const store = await emptyStore()
    const live = {
      NYMBAL_PUBLIC_URL: 'https://shop.example.com',
      NYMBAL_JWT_SECRET: `admin-add-${randomUUID()}`,
    }
    const rows = () =>
      tableSnapshot(store.dbPath, (t) => ['customers', 'refresh_tokens', 'events'].includes(t))
    const before = rows()

    const refused: unknown[] = []
    for (const password of [undefined, '', 'seven77', DEV_PASSWORD]) {
      const run = await adminAdd(store, 'owner@shop.example', {
        ...live,
        NYMBAL_ADMIN_PASSWORD: password,
      })
      refused.push([password, run.code, run.out.includes('NYMBAL_ADMIN_PASSWORD')])
    }

    expect(refused).toEqual([
      [undefined, 1, true],
      ['', 1, true],
      ['seven77', 1, true],
      [DEV_PASSWORD, 1, true],
    ])
    expect(rows()).toEqual(before)
    const own = await adminAdd(store, 'owner@shop.example', {
      ...live,
      NYMBAL_ADMIN_PASSWORD: `own-${randomUUID()}`,
    })
    expect(own.code, own.out.slice(-2000)).toBe(0)
    expect(rows()['customers']!.length).toBe(before['customers']!.length + 1)
  }, 120_000)
})
