import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { closedPort } from '../../../../tests/support/doctor.js'
import {
  openSilentPort,
  pushOf,
  signatureOf,
  startNotificationReceiver,
  type NotificationReceiver,
  type ReceiverAnswer,
} from '../../../../tests/support/notification-receiver.js'
import { workspace } from '../../../../tests/support/project.js'
import { storeProject, type StoreProject } from '../../../../tests/support/start.js'
import { startStripeFake } from '../../../../tests/fixtures/stripe-api/server.mjs'
import { writeUnserved } from '../../../platform/tests/support/raw.js'
import {
  heartbeatConfig,
  heartbeatLines,
  heartbeatRun,
  ownDatabase,
  PUSH_SECRET,
  recordedRuns,
  rowsIn,
  runEnv,
  said,
  spawnHeartbeat,
  startHeartbeatStore,
  STRIPE_SECRET,
  stripeAt,
  type HeartbeatOptions,
  type HeartbeatStore,
} from './fixtures/heartbeat.js'

// Who a heartbeat run tells. Every run here is the built CLI (`pnpm build` first), because what is asked is what has
// arrived once its process has ended. The receiver is an HTTP server in this process that checks each signature; the
// checks go to one running store, or to a closed port when the store is to be down. Each case has a database of its
// own that no server sweeps.

const RUN_MS = 60_000
const STORE_FAILED = /^heartbeat: store FAILED failed: /
/** The line saying the run was not recorded, giving `reason` and nothing else: no statement, no bound value. */
const notRecorded = (reason: string) => new RegExp(`^heartbeat: not recorded: ${reason}$`)

const projects: StoreProject[] = []
/** What a case opened, closed after it. */
const open: Array<{ close(): Promise<unknown> }> = []
let store: HeartbeatStore

beforeAll(async () => {
  store = await startHeartbeatStore(projects)
}, 120_000)

afterEach(async () => {
  for (const it of open.splice(0)) await it.close()
})

afterAll(async () => {
  await store?.stop()
  for (const p of projects) p.remove()
})

async function receiver(answer: ReceiverAnswer = 200): Promise<NotificationReceiver> {
  const r = await startNotificationReceiver({ answer })
  open.push(r)
  return r
}

const webhookTo = (r: NotificationReceiver, over: Record<string, unknown> = {}) => ({
  provider: 'webhook',
  config: { url: r.url, secret: PUSH_SECRET },
  ...over,
})

function project(options: HeartbeatOptions, installed: Record<string, string> = {}): StoreProject {
  const p = storeProject(heartbeatConfig(store.port, options), installed)
  projects.push(p)
  return p
}

/** What the receiver holds, each push by what it says and whether it is signed. */
const told = (r: NotificationReceiver) =>
  r.requests.map((request) => {
    const { key, state, severity, data } = pushOf(request).notification
    return { key, state, severity, data, signed: signatureOf(request, PUSH_SECRET).valid }
  })

const nowhere = async () => `http://127.0.0.1:${await closedPort()}`

describe('AC-12: a payments outage reaches the channel in the run that meets it', () => {
  // Kills: an outage printed and not pushed, pushed by a send the exit cuts off, pushed again every hour, or left
  // without a record; a recovery never told.
  it(
    'AC-12: a healthy run pushes nothing; with the payment provider stopped, one run exits 1 and the receiver then holds one signed critical firing for the card; a second failing run adds none; with the provider back, a run exits 0 and adds one resolved; every run left a store and a card row',
    async () => {
      const inbox = await receiver()
      let stripe = await startStripeFake({ host: '127.0.0.1', secretKey: STRIPE_SECRET })
      const { port } = stripe
      const shop = project(
        {
          card: { customer: 'cus_heartbeat', paymentMethod: 'pm_card_visa' },
          payments: stripeAt(port),
          notifications: webhookTo(inbox),
          // The rows asked about are the store's and the card's.
          heartbeat: { webhooks: false },
        },
        workspace('@nymbalhq/payments-stripe'),
      )
      const db = await ownDatabase(shop)
      const run = async () => {
        const result = await heartbeatRun(shop, runEnv(db))
        return { result, code: result.code, pushes: inbox.requests.length }
      }

      const healthy = await run()
      await stripe.close()
      const outage = await run()
      const still = await run()
      stripe = await startStripeFake({ host: '127.0.0.1', port, secretKey: STRIPE_SECRET })
      open.push(stripe)
      const back = await run()

      const runs = [healthy, outage, still, back]
      expect(
        runs.map(({ code, pushes }) => ({ code, pushes })),
        runs.map((r) => said(r.result)).join('\n\n'),
      ).toEqual([
        { code: 0, pushes: 0 },
        { code: 1, pushes: 1 },
        { code: 1, pushes: 1 },
        { code: 0, pushes: 2 },
      ])
      const [firing, resolved] = told(inbox)
      expect(firing).toMatchObject({
        key: 'heartbeat.card',
        state: 'firing',
        severity: 'critical',
        data: { check: 'card', status: 'provider_unreachable' },
        signed: true,
      })
      expect(resolved).toMatchObject({ key: 'heartbeat.card', state: 'resolved', signed: true })
      expect(await recordedRuns(db)).toEqual([
        'store ok',
        'card ok',
        'store ok',
        'card provider_unreachable',
        'store ok',
        'card provider_unreachable',
        'store ok',
        'card ok',
      ])
    },
    RUN_MS * 3,
  )
})

describe('AC-13: the store is down and its database cannot be used', () => {
  interface Unusable {
    infrastructure?: Record<string, unknown>
    env: NodeJS.ProcessEnv
    /** A SQLite file that must not appear. */
    never?: string
    /** The database whose writes are refused, and what it still records. */
    db?: string
    recorded?: string[]
    close?: { close(): Promise<unknown> }
    /** Each run waits out the bound on opening the database, so the two run side by side. */
    slow?: true
    /** Why the run says it was not recorded, as a pattern. */
    reason: string
  }

  const onPostgres = async (
    port: number,
    reason: string,
    close?: Unusable['close'],
  ): Promise<Unusable> => ({
    infrastructure: { commandStore: 'postgres' },
    env: runEnv(undefined, { DATABASE_URL: `postgres://nymbal:nymbal@127.0.0.1:${port}/nymbal` }),
    reason,
    ...(close !== undefined && { close }),
  })

  /** A migrated database on which every insert into `table` fails, as on a full disk. */
  async function refusingWrites(table: string, recorded: string[]): Promise<Unusable> {
    const db = await ownDatabase(projects[0]!)
    await writeUnserved(
      'sqlite',
      db,
      `CREATE TRIGGER full_disk BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'disk is full'); END`,
    )
    return { env: runEnv(db), db, recorded, reason: 'disk is full' }
  }

  const forms: Array<[string, () => Promise<Unusable>]> = [
    [
      'is a Postgres on a closed port',
      async () => {
        const port = await closedPort()
        return onPostgres(port, `connect ECONNREFUSED 127\\.0\\.0\\.1:${port}`)
      },
    ],
    [
      'is a Postgres that accepts and never answers',
      async () => {
        const silent = await openSilentPort()
        return {
          ...(await onPostgres(silent.port, 'no answer within \\d+ ms', silent)),
          slow: true,
        }
      },
    ],
    [
      'is a SQLite file that is missing',
      async () => {
        const never = join(projects[0]!.dir, 'no-such-store.db')
        const path = never.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        return { env: runEnv(never), never, reason: `no database at ${path}` }
      },
    ],
    ['refuses the run’s row', () => refusingWrites('heartbeat_runs', [])],
    [
      'takes the run’s row and refuses the notification',
      () => refusingWrites('notifications', ['store failed', 'store failed']),
    ],
  ]

  // Kills: the one case the heartbeat exists for sending no alert, or ending on an uncaught error.
  it.each(forms)(
    'AC-13: when the database %s, each run prints the store line and that it was not recorded, exits 1, and pushes one signed firing marked as not recorded',
    async (_form, prepare) => {
      const inbox = await receiver()
      const unusable = await prepare()
      if (unusable.close !== undefined) open.push(unusable.close)
      const shop = project({
        apiUrl: await nowhere(),
        notifications: webhookTo(inbox),
        ...(unusable.infrastructure !== undefined && { infrastructure: unusable.infrastructure }),
      })

      const run = () => heartbeatRun(shop, unusable.env, RUN_MS)
      const first = run()
      if (unusable.slow === undefined) await first
      const early = inbox.requests.length
      const runs = await Promise.all([first, run()])

      for (const run of runs) {
        expect(run.code, said(run)).toBe(1)
        expect(heartbeatLines(run.stderr), said(run)).toEqual([
          expect.stringMatching(STORE_FAILED),
          expect.stringMatching(notRecorded(unusable.reason)),
        ])
      }
      expect(early).toBe(unusable.slow === undefined ? 1 : 0)
      expect(told(inbox)).toEqual(
        Array.from({ length: 2 }, () => ({
          key: 'heartbeat.store',
          state: 'firing',
          severity: 'critical',
          data: { check: 'store', status: 'failed', step: 'health', recorded: false },
          signed: true,
        })),
      )
      expect(unusable.never !== undefined && existsSync(unusable.never)).toBe(false)
      expect(unusable.db === undefined ? undefined : await recordedRuns(unusable.db)).toEqual(
        unusable.recorded,
      )
    },
    RUN_MS * 2 + 10_000,
  )

  // Kills: a secret that is saved in the database which is down reported as a misconfiguration, whose exit cron reads
  // as something other than "the store is down".
  it(
    'AC-13: with the database down and the webhook’s secret set nowhere the run can read, it exits 1 saying the notification was not delivered, and calls nothing misconfigured',
    async () => {
      const inbox = await receiver()
      const { infrastructure, env } = await onPostgres(await closedPort(), 'ECONNREFUSED')
      const shop = project({
        apiUrl: await nowhere(),
        notifications: { provider: 'webhook', config: { url: inbox.url } },
        infrastructure: infrastructure!,
      })

      const run = await heartbeatRun(shop, env, RUN_MS)

      const lines = heartbeatLines(run.stderr)
      expect(run.code, said(run)).toBe(1)
      expect(
        lines.filter((l) => /^heartbeat: notification heartbeat\.store not delivered \(/.test(l)),
        said(run),
      ).toHaveLength(1)
      expect(lines.filter((l) => /misconfigured/.test(l))).toEqual([])
      expect(inbox.requests).toEqual([])
    },
    RUN_MS + 10_000,
  )
})

describe('AC-14: a channel’s fault never changes a run', () => {
  /** A run's own check lines and exit, without what differs from run to run. */
  const outcome = (run: Awaited<ReturnType<typeof heartbeatRun>>) => ({
    code: run.code,
    checks: [...heartbeatLines(run.stdout), ...heartbeatLines(run.stderr)]
      .filter((l) => /^heartbeat: (store|card) /.test(l))
      .map((l) => l.replace(/order \S+/, 'order <n>').replace(/\(\d+ ms\)/, '(<n> ms)')),
  })
  const others = (run: Awaited<ReturnType<typeof heartbeatRun>>) =>
    heartbeatLines(run.stderr).filter((l) => !/^heartbeat: (store|card) /.test(l))
  const DECLINED = { customer: 'cus_stub_decline', paymentMethod: 'pm_stub' }
  const notificationsIn = (db: string) =>
    rowsIn<{ status: string; attempts: number; channels: string }>(
      db,
      'SELECT status, attempts, channels FROM notifications',
    )

  // Kills: a dead receiver failing a check that passed, hanging the run, or going unsaid.
  it(
    'AC-14: with the receiver stopped, the check lines and the exit are those of a run on native, one line more says the notification is pending, and its row waits after one attempt',
    async () => {
      const gone = await receiver()
      await gone.close()
      const quiet = project({ card: DECLINED, notifications: { provider: 'native' } })
      const pushing = project({ card: DECLINED, notifications: webhookTo(gone) })
      const db = await ownDatabase(pushing)

      const onNative = await heartbeatRun(quiet, runEnv(await ownDatabase(quiet)))
      const onDead = await heartbeatRun(pushing, runEnv(db))

      expect(outcome(onDead), said(onDead)).toEqual(outcome(onNative))
      expect(outcome(onDead).code).toBe(1)
      expect(others(onNative), said(onNative)).toEqual([])
      expect(others(onDead), said(onDead)).toEqual([
        expect.stringMatching(
          /^heartbeat: notification heartbeat\.card not delivered \(pending\): .*ECONNREFUSED/,
        ),
      ])
      expect((await notificationsIn(db)).map((r) => [r.status, r.attempts])).toEqual([
        ['pending', 1],
      ])
    },
    RUN_MS * 2,
  )

  // Kills: a mail set-up without its key stopping the push, or losing the addresses, which the server can still mail.
  it(
    'AC-14: with two addresses whose email provider has no key anywhere, the push arrives, the run says the emails were not sent, and the row stays pending on the two addresses alone',
    async () => {
      const inbox = await receiver()
      const addresses = ['owner@shop.example', 'ops@shop.example']
      const shop = project(
        {
          card: DECLINED,
          email: { provider: 'resend', config: { from: 'shop@shop.example' } },
          notifications: webhookTo(inbox, { email: addresses }),
        },
        workspace('@nymbalhq/email-resend'),
      )
      const db = await ownDatabase(shop)

      const run = await heartbeatRun(shop, runEnv(db))

      expect(run.code, said(run)).toBe(1)
      expect(told(inbox)).toEqual([
        expect.objectContaining({ key: 'heartbeat.card', state: 'firing', severity: 'warning' }),
      ])
      expect(others(run).sort(), said(run)).toEqual([
        expect.stringMatching(/^heartbeat: notification emails not sent: \S/),
        expect.stringMatching(
          /^heartbeat: notification heartbeat\.card not delivered \(pending\): /,
        ),
      ])
      const rows = await notificationsIn(db)
      expect(rows.map((r) => [r.status, JSON.parse(r.channels)])).toEqual([
        [
          'pending',
          {
            webhook: 'delivered',
            ...Object.fromEntries(addresses.map((a) => [`email:${a}`, 'pending'])),
          },
        ],
      ])
    },
    RUN_MS,
  )
})

describe('AC-20: a refusal comes last', () => {
  const CARD = { customer: 'cus_heartbeat', paymentMethod: 'pm_card_visa' }

  /** The project's config module, with an `adapters` export written as `adapters` says. */
  function withAdapters(shop: StoreProject, options: HeartbeatOptions, adapters: string): void {
    writeFileSync(
      join(shop.dir, 'nymbal.config.ts'),
      [
        "import { appendFileSync } from 'node:fs'",
        'const slot = (kind: string, providerName: string, words: string[]) => ({',
        '  kind, providerName, capabilities: () => words, producesEvents: [], consumesEvents: [],',
        "  initialize: async () => undefined, healthCheck: async () => ({ status: 'healthy' }),",
        '})',
        `export const adapters = ${adapters}`,
        `export default ${JSON.stringify(heartbeatConfig(store.port, options), null, 2)}`,
        '',
      ].join('\n'),
    )
  }

  // Kills: a misconfigured card hiding that the store is down, or paging as a card fault.
  it.each([
    ['a payments key is set nowhere', 'payments.secretKey'],
    ['the payments provider cannot charge a saved card', 'heartbeat.card'],
  ])(
    'AC-20: with the store down, both card ids set, and %s: the store line, its row and its one firing come first, then one refusal, exit 2, and no card line',
    async (what, names) => {
      const inbox = await receiver()
      const options: HeartbeatOptions = {
        apiUrl: await nowhere(),
        card: CARD,
        notifications: webhookTo(inbox),
        payments: names.startsWith('payments')
          ? { provider: 'stripe', config: { webhookSecret: 'whsec_heartbeat_told' } }
          : { provider: 'custom' },
      }
      const shop = project(options, workspace('@nymbalhq/payments-stripe'))
      if (options.payments!['provider'] === 'custom') {
        withAdapters(shop, options, "{ payments: slot('payments', 'no-saved-card', ['intent']) }")
      }
      const db = await ownDatabase(shop)

      const run = await heartbeatRun(shop, runEnv(db))

      expect(run.code, `${what}\n${said(run)}`).toBe(2)
      expect(heartbeatLines(run.stderr), said(run)).toEqual([
        expect.stringMatching(STORE_FAILED),
        expect.stringContaining(names),
      ])
      expect(heartbeatLines(run.stdout)).toEqual([])
      expect(told(inbox)).toEqual([
        expect.objectContaining({
          key: 'heartbeat.store',
          state: 'firing',
          severity: 'critical',
          signed: true,
        }),
      ])
      expect(await recordedRuns(db)).toEqual(['store failed'])
    },
    RUN_MS,
  )

  // Kills: a channel without its secret silencing the other channels, or refusing before anybody is told.
  it(
    'AC-20: with the store down, a webhook without its secret and one address: the store line and row, the address is mailed, then one refusal naming the secret, exit 2',
    async () => {
      const inbox = await receiver()
      const options: HeartbeatOptions = {
        apiUrl: await nowhere(),
        email: { provider: 'custom' },
        notifications: {
          provider: 'webhook',
          config: { url: inbox.url },
          email: ['ops@shop.example'],
        },
      }
      const shop = project(options)
      const mailbox = join(shop.dir, 'mailbox.log')
      withAdapters(
        shop,
        options,
        `{ email: { ...slot('email', 'test-post', ['transactional']),
          syncCustomerToList: async () => undefined, removeCustomerFromList: async () => undefined,
          sendTransactional: async (mail: { to: string; template: string }) => {
            appendFileSync(${JSON.stringify(mailbox)}, JSON.stringify([mail.to, mail.template]) + '\\n')
            return { messageId: null, accepted: true }
          } } }`,
      )
      const db = await ownDatabase(shop)

      const run = await heartbeatRun(shop, runEnv(db))

      const lines = heartbeatLines(run.stderr)
      expect(run.code, said(run)).toBe(2)
      expect(lines[0], said(run)).toMatch(STORE_FAILED)
      expect(lines.filter((l) => /misconfigured/.test(l))).toEqual([lines.at(-1)])
      expect(lines.at(-1)).toMatch(
        /^heartbeat: commerce\.notifications is misconfigured: .*commerce\.notifications\.config\.secret/,
      )
      const mailed = existsSync(mailbox) ? readFileSync(mailbox, 'utf8').trim().split('\n') : []
      expect(mailed.map((l) => JSON.parse(l) as unknown)).toEqual([
        ['ops@shop.example', 'notification'],
      ])
      expect(inbox.requests).toEqual([])
      expect(await recordedRuns(db)).toEqual(['store failed'])
    },
    RUN_MS,
  )
})

describe('AC-21: the store’s alert waits for no other check', () => {
  // Kills: the alert that the store is down held back by a payment provider that hangs, and lost to cron's timeout.
  it(
    'AC-21: with the store down and the payment provider accepting and never answering, the firing arrives and its run is recorded within 15 s of the store line, while the process still runs and has printed no card line',
    async () => {
      const inbox = await receiver()
      const provider = await openSilentPort()
      open.push(provider)
      const shop = project(
        {
          apiUrl: await nowhere(),
          card: { customer: 'cus_heartbeat', paymentMethod: 'pm_card_visa' },
          payments: stripeAt(provider.port),
          notifications: webhookTo(inbox),
        },
        workspace('@nymbalhq/payments-stripe'),
      )
      const db = await ownDatabase(shop)
      const until = async (done: () => boolean | Promise<boolean>, withinMs: number) => {
        const deadline = Date.now() + withinMs
        while (!(await done())) {
          if (Date.now() > deadline) return false
          await new Promise((resolve) => setTimeout(resolve, 50))
        }
        return true
      }

      const run = spawnHeartbeat(shop, runEnv(db))
      try {
        const failed = () => heartbeatLines(run.output()).some((l) => STORE_FAILED.test(l))
        expect(await until(failed, 30_000), run.output()).toBe(true)
        const inTime = await until(() => inbox.requests.length > 0, 15_000)

        expect(inTime, run.output()).toBe(true)
        expect(told(inbox)).toEqual([
          expect.objectContaining({ key: 'heartbeat.store', state: 'firing', signed: true }),
        ])
        expect(await recordedRuns(db)).toEqual(['store failed'])
        // The payment provider has been asked and has not answered: the card check is what the run now waits on.
        expect(await until(() => provider.accepted() > 0, 10_000), run.output()).toBe(true)
        expect(run.running()).toBe(true)
        expect(heartbeatLines(run.output()).filter((l) => /^heartbeat: card /.test(l))).toEqual([])
      } finally {
        await run.stop()
      }
    },
    RUN_MS,
  )
})
