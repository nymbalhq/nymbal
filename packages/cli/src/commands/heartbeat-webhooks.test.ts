import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { NymbalConfig } from '@nymbalhq/config'
import { closedPort } from '../../../../tests/support/doctor.js'
import {
  openSilentPort,
  pushOf,
  signatureOf,
  startNotificationReceiver,
  type NotificationReceiver,
} from '../../../../tests/support/notification-receiver.js'
import { workspace } from '../../../../tests/support/project.js'
import { storeProject, type StoreProject } from '../../../../tests/support/start.js'
import { startStripeFake, type StripeFake } from '../../../../tests/fixtures/stripe-api/server.mjs'
import { InMemoryDocumentStore } from '../../../platform/src/document-store/in-memory.js'
import { createCommandStore } from '../../../platform/src/db/command-store.js'
import { buildRepositories } from '../../../platform/src/repositories/index.js'
import { quotedCheckout } from '../../../platform/tests/support/heartbeat.js'
import { insertOrders } from '../../../platform/tests/support/listed-orders.js'
import { writeUnserved } from '../../../platform/tests/support/raw.js'
import { shopper } from '../../../platform/tests/support/shopper.js'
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
  STRIPE_WEBHOOK_SECRET,
  stripeAt,
  type HeartbeatOptions,
  type HeartbeatStore,
} from './fixtures/heartbeat.js'
import { runInProcess } from './fixtures/in-process.js'
import { settling } from '../heartbeat/webhook-check.js'

// The heartbeat's webhook check as cron runs it: does the payment provider hold money for orders still pending here?
// One store takes its payments through the offline Stripe, which delivers no webhook of its own, and tells a receiver
// in this process. A case that needs no order of that store has a database of its own, whose orders are written
// straight into it. The run against a provider that never answers waits out the check's whole budget, so it starts
// with the file and goes on beside the other cases; its own case reads it last.

const RUN_MS = 60_000
const HOUR = 3_600_000
const STRIPE = workspace('@nymbalhq/payments-stripe')
const STORE_OK = /^heartbeat: store ok: /
const STORE_FAILED = /^heartbeat: store FAILED failed: /
const WEBHOOKS = /^heartbeat: webhooks /

const projects: StoreProject[] = []
let inbox: NotificationReceiver
let stripe: StripeFake
let store: HeartbeatStore
let hung: ReturnType<typeof startHungRun> | undefined

beforeAll(async () => {
  inbox = await startNotificationReceiver()
  stripe = await startStripeFake({ host: '127.0.0.1', secretKey: STRIPE_SECRET })
  store = await startHeartbeatStore(
    projects,
    { payments: stripeAt(stripe.port), notifications: webhookTo(inbox) },
    STRIPE,
  )
  hung = startHungRun()
  // Its case is where a failure to start is told.
  hung.catch(() => undefined)
}, 120_000)

afterAll(async () => {
  await (await hung?.catch(() => undefined))?.close()
  await store?.stop()
  await stripe?.close()
  await inbox?.close()
  for (const p of projects) p.remove()
})

const webhookTo = (r: NotificationReceiver) => ({
  provider: 'webhook',
  config: { url: r.url, secret: PUSH_SECRET },
})

/** A project of the store's heartbeat that differs in what `options` says. */
function project(options: HeartbeatOptions, installed: Record<string, string> = {}): StoreProject {
  const p = storeProject(heartbeatConfig(store.port, options), installed)
  projects.push(p)
  return p
}

/** What a receiver holds, each push by what it says and whether it is signed. */
const told = (r: NotificationReceiver) =>
  r.requests.map((request) => {
    const { key, state, severity } = pushOf(request).notification
    return { key, state, severity, signed: signatureOf(request, PUSH_SECRET).valid }
  })

/** The heartbeat's lines of a run, stdout then stderr. */
const linesOf = (run: { stdout: string; stderr: string }) => [
  ...heartbeatLines(run.stdout),
  ...heartbeatLines(run.stderr),
]

/** One pending order an hour old, holding `intent`, in a database no server serves; its number. */
async function pendingOrder(db: string, intent: string): Promise<string> {
  const config = { infrastructure: { commandStore: 'sqlite' } } as unknown as NymbalConfig
  const opened = createCommandStore(config, { sqlitePath: db })
  try {
    const repos = buildRepositories(opened, new InMemoryDocumentStore({ sweepIntervalMs: 0 }))
    const [order] = await insertOrders({ store: opened, repos }, [
      { status: 'pending', createdAt: new Date(Date.now() - HOUR), paymentIntentId: intent },
    ])
    return order!.orderNumber
  } finally {
    await opened.close()
  }
}

const nowhere = async () => `http://127.0.0.1:${await closedPort()}`

/** A payment intent at the provider that nobody has paid; its id. */
async function createIntent(): Promise<string> {
  const res = await fetch(`${stripe.url}/v1/payment_intents`, {
    method: 'POST',
    headers: { authorization: `Bearer ${STRIPE_SECRET}` },
    body: new URLSearchParams({ amount: '1200', currency: 'gbp' }),
  })
  if (res.status !== 200) throw new Error(`create an intent: ${res.status} ${await res.text()}`)
  return ((await res.json()) as { id: string }).id
}

/** The shopper's card step, as Stripe.js sends it: the intent is captured and no webhook goes out. */
async function pay(intent: string): Promise<void> {
  const res = await fetch(`${stripe.url}/v1/payment_intents/${intent}/confirm`, {
    method: 'POST',
    headers: { authorization: `Bearer ${STRIPE_SECRET}` },
  })
  if (res.status !== 200) throw new Error(`confirm ${intent}: ${res.status} ${await res.text()}`)
}

describe('AC-3: a paid order whose webhook never came', () => {
  /** A shopper's order at the running store: its number and its payment intent. */
  async function placeOrder(): Promise<{ orderNumber: string; intent: string }> {
    const base = `http://127.0.0.1:${store.port}`
    const listing = await shopper(base).call<{
      items: Array<{
        id: string
        variants: Array<{ id: string; priceMinor: number; stock: number }>
      }>
    }>('GET', '/api/products?limit=20')
    const product = listing.body.data!.items.find((p) => (p.variants[0]?.stock ?? 0) > 0)!
    const { id, priceMinor, stock } = product.variants[0]!
    const { answer } = await quotedCheckout(
      base,
      { productId: product.id, variantId: id, priceMinor, initialStock: stock },
      `shopper-${randomUUID().slice(0, 8)}@shop.example`,
    )
    if (answer.status !== 200) throw new Error(`checkout: ${JSON.stringify(answer.body)}`)
    const { orderNumber, paymentIntent } = answer.body.data!
    return { orderNumber, intent: paymentIntent.id }
  }

  // Kills: shoppers charged for orders that never confirm with nobody told; the merchant told it recovered while the
  // money is still held, because the order grew old or the provider could not be asked; a check that settles the
  // order itself.
  it(
    'AC-3: a run says webhook_silent naming the order, exits 1 and sends one critical firing; the order a day older, then unreadable at the provider, keeps the run failing and sends nothing more; once the webhook arrives a run is ok, exits 0 and sends one resolved',
    async () => {
      const { orderNumber, intent } = await placeOrder()
      await pay(intent)
      const askedFrom = stripe.received.length
      const aged = (ms: number) =>
        writeUnserved(
          'sqlite',
          store.db,
          'UPDATE orders SET created_at = ? WHERE order_number = ?',
          [new Date(Date.now() - ms).toISOString(), orderNumber],
        )
      const run = async () => {
        const result = await heartbeatRun(store.project, runEnv(store.db))
        const lines = linesOf(result)
        return { said: said(result), code: result.code, lines, pushes: inbox.requests.length }
      }

      await aged(20 * 60_000)
      const silent = await run()
      await aged(30 * HOUR)
      const older = await run()
      stripe.unreadable(intent, 'An unknown error occurred at the provider.')
      const unreadable = await run()
      const [left] = await rowsIn<{ status: string }>(
        store.db,
        `SELECT status FROM orders WHERE order_number = '${orderNumber}'`,
      )
      const asked = stripe.received.slice(askedFrom).filter((r) => r.path.includes(intent))
      const webhook = await stripe.deliver(intent, {
        url: `http://127.0.0.1:${store.port}/api/webhooks/stripe`,
        secret: STRIPE_WEBHOOK_SECRET,
      })
      const back = await run()

      const runs = [silent, older, unreadable, back]
      const output = runs.map((r) => r.said).join('\n\n')
      const paid = expect.stringMatching(
        new RegExp(
          `^heartbeat: webhooks FAILED webhook_silent: 1 of 1 pending orders are paid .*\\(${orderNumber}\\)`,
        ),
      )
      expect(
        runs.map(({ code, lines, pushes }) => ({ code, lines, pushes })),
        output,
      ).toEqual([
        { code: 1, lines: [expect.stringMatching(STORE_OK), paid], pushes: 1 },
        { code: 1, lines: [expect.stringMatching(STORE_OK), paid], pushes: 1 },
        {
          code: 1,
          lines: [
            expect.stringMatching(STORE_OK),
            expect.stringMatching(
              new RegExp(
                `^heartbeat: webhooks FAILED failed: could not ask the provider about 1 of 1 payments \\(${orderNumber}\\): `,
              ),
            ),
          ],
          pushes: 1,
        },
        {
          code: 0,
          lines: [
            expect.stringMatching(STORE_OK),
            expect.stringMatching(
              /^heartbeat: webhooks ok: no pending payment to check \(\d+ ms\)$/,
            ),
          ],
          pushes: 2,
        },
      ])
      expect(told(inbox)).toEqual([
        { key: 'heartbeat.webhooks', state: 'firing', severity: 'critical', signed: true },
        expect.objectContaining({ key: 'heartbeat.webhooks', state: 'resolved', signed: true }),
      ])
      expect(pushOf(inbox.requests[0]!).notification.summary).toContain(orderNumber)
      // The check only looked: one read of the payment a run, and the order as it was until its webhook came.
      expect(left?.status).toBe('pending')
      expect(asked.map((r) => r.method)).toEqual(['GET', 'GET', 'GET'])
      expect(webhook.status, webhook.body).toBe(200)
    },
    RUN_MS * 3,
  )
})

describe('AC-4: the webhook check runs only where it can', () => {
  /** What a run in this process printed of the webhook check, and its exit. */
  async function ran(shop: StoreProject, db: string) {
    const result = await runInProcess(['heartbeat'], { cwd: shop.dir, env: runEnv(db) })
    const lines = linesOf(result)
    return {
      said: said(result),
      code: result.code,
      storeOk: lines.some((l) => STORE_OK.test(l)),
      webhooks: lines.filter((l) => WEBHOOKS.test(l)),
    }
  }
  const outcomes = (runs: Array<Awaited<ReturnType<typeof ran>>>) =>
    runs.map(({ code, storeOk, webhooks }) => ({ code, storeOk, webhooks }))

  // Kills: a store on the native stub, whose payments no webhook confirms, getting a failing check every hour; a
  // switch that does not switch.
  it(
    'AC-4: over one database with an order paid at the provider and pending here: native payments, or heartbeat.webhooks false, print no webhooks line, record no such row and exit 0; Stripe with no switch set reports it',
    async () => {
      const id = await createIntent()
      await pay(id)
      const payments = stripeAt(stripe.port)
      const native = project({})
      const off = project({ payments, heartbeat: { webhooks: false } }, STRIPE)
      const on = project({ payments }, STRIPE)
      const db = await ownDatabase(native)
      const orderNumber = await pendingOrder(db, id)

      const runs = [await ran(native, db), await ran(off, db), await ran(on, db)]

      expect(outcomes(runs), runs.map((r) => r.said).join('\n\n')).toEqual([
        { code: 0, storeOk: true, webhooks: [] },
        { code: 0, storeOk: true, webhooks: [] },
        { code: 1, storeOk: true, webhooks: [expect.stringContaining(orderNumber)] },
      ])
      expect(await recordedRuns(db)).toEqual([
        'store ok',
        'store ok',
        'store ok',
        'webhooks webhook_silent',
      ])
    },
    RUN_MS,
  )

  // Kills: a provider that cannot be built passing as nothing to report while an order waits on it, or failing a run
  // that has nothing to ask it or no store to ask about.
  it(
    'AC-4: with no card ids and a payments adapter that does not build: a database that cannot be opened, or read for its orders, gives no webhooks line and exit 0; an open one is ok with nothing pending, and with a pending payment fails naming the reason, exit 1',
    async () => {
      const shop = project({ payments: { provider: 'custom' } })
      writeFileSync(
        join(shop.dir, 'nymbal.config.ts'),
        [
          'export const adapters = { payments: {',
          "  kind: 'payments', providerName: 'sealed', producesEvents: [], consumesEvents: [],",
          "  capabilities: () => ['intent', 'webhook'],",
          "  initialize: async () => { throw new Error('the key vault is sealed') },",
          "  healthCheck: async () => ({ status: 'down' }),",
          '} }',
          `export default ${JSON.stringify(
            heartbeatConfig(store.port, { payments: { provider: 'custom' } }),
          )}`,
        ].join('\n'),
      )
      const missing = join(shop.dir, 'no-such-store.db')
      const noOrders = await ownDatabase(shop)
      await writeUnserved('sqlite', noOrders, 'DROP TABLE orders')
      const nothingPending = await ownDatabase(shop)
      const onePending = await ownDatabase(shop)
      const orderNumber = await pendingOrder(onePending, 'pi_waiting')

      const runs = []
      for (const db of [missing, noOrders, nothingPending, onePending]) {
        runs.push(await ran(shop, db))
      }

      expect(outcomes(runs), runs.map((r) => r.said).join('\n\n')).toEqual([
        { code: 0, storeOk: true, webhooks: [] },
        { code: 0, storeOk: true, webhooks: [] },
        {
          code: 0,
          storeOk: true,
          webhooks: [
            expect.stringMatching(/^heartbeat: webhooks ok: no pending payment to check /),
          ],
        },
        {
          code: 1,
          storeOk: true,
          webhooks: [
            expect.stringMatching(
              new RegExp(
                `^heartbeat: webhooks FAILED failed: could not ask the provider about 1 of 1 payments \\(${orderNumber}\\): .*the key vault is sealed`,
              ),
            ),
          ],
        },
      ])
    },
    RUN_MS,
  )

  // Kills: a card check that cannot run taking the webhook check with it, or the card's refusal printed before it.
  it(
    'AC-4: with both card ids set and a provider that cannot charge a saved card but delivers webhooks, the webhook check still reports the paid order, then the card is refused, exit 2',
    async () => {
      const card = { customer: 'cus_heartbeat', paymentMethod: 'pm_card_visa' }
      const shop = project({ payments: { provider: 'custom' }, card })
      writeFileSync(
        join(shop.dir, 'nymbal.config.ts'),
        [
          'export const adapters = { payments: {',
          "  kind: 'payments', providerName: 'no-saved-card', producesEvents: [], consumesEvents: [],",
          "  capabilities: () => ['intent', 'webhook'],",
          "  initialize: async () => undefined, healthCheck: async () => ({ status: 'healthy' }),",
          '  getPaymentIntent: async (id: string) =>',
          "    ({ id, clientSecret: `${id}_secret`, amountMinor: 1200, currency: 'GBP', status: 'succeeded' }),",
          '} }',
          `export default ${JSON.stringify(
            heartbeatConfig(store.port, { payments: { provider: 'custom' }, card }),
          )}`,
        ].join('\n'),
      )
      const db = await ownDatabase(shop)
      const orderNumber = await pendingOrder(db, 'pi_paid')

      const result = await runInProcess(['heartbeat'], { cwd: shop.dir, env: runEnv(db) })

      expect(result.code, said(result)).toBe(2)
      expect(linesOf(result)).toEqual([
        expect.stringMatching(STORE_OK),
        expect.stringMatching(
          new RegExp(`^heartbeat: webhooks FAILED webhook_silent: 1 of 1 .*\\(${orderNumber}\\)`),
        ),
        expect.stringMatching(/^heartbeat: heartbeat\.card is set, .*cannot charge a saved card/),
      ])
      expect(await recordedRuns(db)).toEqual(['store ok', 'webhooks webhook_silent'])
    },
    RUN_MS,
  )
})

describe('AC-5: a payments key set nowhere', () => {
  // Kills: a check that is on by default ending the run before anybody hears that the store is down, a refusal that
  // does not say which switch asks for the key, and one for a check that could not have run.
  it(
    'AC-5: with no card ids the store’s line, row and alert come first, then one refusal naming the key and heartbeat.webhooks, exit 2; with no database to check either, there is no refusal',
    async () => {
      const received = await startNotificationReceiver()
      try {
        const { config } = stripeAt(stripe.port)
        const keyless = {
          payments: { provider: 'stripe', config: { ...config, secretKey: undefined } },
          notifications: webhookTo(received),
        }
        const up = project(keyless, STRIPE)
        const down = project({ ...keyless, apiUrl: await nowhere() }, STRIPE)
        const [upDb, downDb] = [await ownDatabase(up), await ownDatabase(down)]

        const healthy = await heartbeatRun(up, runEnv(upDb))
        const pushedWhileUp = received.requests.length
        const outage = await heartbeatRun(down, runEnv(downDb))
        const pushedWhileDown = told(received)
        const unopened = await heartbeatRun(up, runEnv(join(up.dir, 'no-such-store.db')))

        const refusal = expect.stringMatching(
          /^(?=.*payments\.secretKey)(?=.*heartbeat\.webhooks)heartbeat: /,
        )
        expect(healthy.code, said(healthy)).toBe(2)
        expect(linesOf(healthy)).toEqual([expect.stringMatching(STORE_OK), refusal])
        expect(await recordedRuns(upDb)).toEqual(['store ok'])
        expect(pushedWhileUp).toBe(0)
        expect(outage.code, said(outage)).toBe(2)
        expect(linesOf(outage)).toEqual([expect.stringMatching(STORE_FAILED), refusal])
        expect(await recordedRuns(downDb)).toEqual(['store failed'])
        expect(pushedWhileDown).toEqual([
          { key: 'heartbeat.store', state: 'firing', severity: 'critical', signed: true },
        ])
        expect(unopened.code, said(unopened)).toBe(0)
        expect(linesOf(unopened)).toEqual([
          expect.stringMatching(STORE_OK),
          expect.stringMatching(/^heartbeat: not recorded: no database at /),
        ])
      } finally {
        await received.close()
      }
    },
    RUN_MS * 2,
  )
})

describe('AC-5: a further paid order while the first is unsettled', () => {
  // Kills: the merchant told of the first stuck order and never of the rest, or told of them at every run; the
  // orders left, once one is settled, taken for news.
  it(
    'AC-5: a second paid order is in the run’s line at once and is pushed once the first push is six hours old, naming it and keeping both; the runs after it, one with the first order cancelled, send nothing; with both cancelled a run is ok and sends one resolved',
    async () => {
      const received = await startNotificationReceiver()
      const wait = settling.ms
      settling.ms = 50
      try {
        const shop = project(
          { payments: stripeAt(stripe.port), notifications: webhookTo(received) },
          STRIPE,
        )
        const db = await ownDatabase(shop)
        const intents = [await createIntent(), await createIntent()] as const
        const first = await pendingOrder(db, intents[0])
        const second = await pendingOrder(db, intents[1])
        const run = async () => {
          const result = await runInProcess(['heartbeat'], { cwd: shop.dir, env: runEnv(db) })
          return {
            said: said(result),
            code: result.code,
            webhooks: linesOf(result).filter((l) => WEBHOOKS.test(l)),
            pushes: received.requests.length,
          }
        }
        /** The newest notification as if it had been sent seven hours ago. */
        const age = () =>
          writeUnserved(
            'sqlite',
            db,
            'UPDATE notifications SET created_at = ? WHERE id = (SELECT max(id) FROM notifications)',
            [new Date(Date.now() - 7 * HOUR).toISOString()],
          )
        const cancel = (orderNumber: string) =>
          writeUnserved(
            'sqlite',
            db,
            "UPDATE orders SET status = 'cancelled' WHERE order_number = ?",
            [orderNumber],
          )

        await pay(intents[0])
        const alone = await run()
        await pay(intents[1])
        const soon = await run()
        await age()
        const later = await run()
        const next = await run()
        await age()
        await cancel(first)
        const fewer = await run()
        await cancel(second)
        const back = await run()

        const runs = [alone, soon, later, next, fewer, back]
        const silent = (paid: number, of: number, ...orders: string[]) => [
          expect.stringMatching(
            new RegExp(
              `^heartbeat: webhooks FAILED webhook_silent: ${paid} of ${of} pending orders are paid .*\\(${orders.join(', ')}\\)`,
            ),
          ),
        ]
        expect(
          runs.map(({ code, webhooks, pushes }) => ({ code, webhooks, pushes })),
          runs.map((r) => r.said).join('\n\n'),
        ).toEqual([
          { code: 1, webhooks: silent(1, 2, first), pushes: 1 },
          { code: 1, webhooks: silent(2, 2, second, first), pushes: 1 },
          { code: 1, webhooks: silent(2, 2, second, first), pushes: 2 },
          { code: 1, webhooks: silent(2, 2, second, first), pushes: 2 },
          { code: 1, webhooks: silent(1, 1, second), pushes: 2 },
          {
            code: 0,
            webhooks: [
              expect.stringMatching(/^heartbeat: webhooks ok: no pending payment to check /),
            ],
            pushes: 3,
          },
        ])
        expect(told(received)).toEqual([
          { key: 'heartbeat.webhooks', state: 'firing', severity: 'critical', signed: true },
          { key: 'heartbeat.webhooks', state: 'firing', severity: 'critical', signed: true },
          expect.objectContaining({ key: 'heartbeat.webhooks', state: 'resolved', signed: true }),
        ])
        const { summary, data } = pushOf(received.requests[1]!).notification
        expect(summary).toContain(second)
        expect((JSON.parse(String(data['subjects'])) as string[]).sort()).toEqual(
          [first, second].sort(),
        )
      } finally {
        settling.ms = wait
        await received.close()
      }
    },
    RUN_MS,
  )
})

/** One run with the store down and a payment provider that takes the connection and never answers. */
async function startHungRun() {
  const received = await startNotificationReceiver()
  const provider = await openSilentPort()
  const shop = project(
    {
      apiUrl: await nowhere(),
      payments: stripeAt(provider.port),
      notifications: webhookTo(received),
    },
    STRIPE,
  )
  const db = await ownDatabase(shop)
  const orderNumber = await pendingOrder(db, 'pi_waiting')
  const run = spawnHeartbeat(shop, runEnv(db))
  /** The webhooks line, and when it was read here; none when the run ends without one. */
  const line = (async () => {
    let over = false
    void run.exited.then(() => (over = true))
    for (;;) {
      const last = over
      const text = heartbeatLines(run.output()).find((l) => WEBHOOKS.test(l))
      if (text !== undefined || last) return { text, at: Date.now() }
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  })()
  return {
    db,
    line,
    orderNumber,
    provider,
    received,
    run,
    async close() {
      await run.stop()
      await provider.close()
      await received.close()
    },
  }
}

describe('AC-9: a payment provider that never answers', () => {
  // Kills: the alert that the store is down waiting on the webhook check, and a hung provider holding the run until
  // cron kills it, unsaid.
  it(
    'AC-9: with the store down as well, the store’s firing has arrived before the webhooks line is printed, which comes within 35 s of it, says nobody answered, and is told as a warning; exit 1',
    async () => {
      const { db, line, orderNumber, provider, received, run } = await hung!

      const { text, at } = await line
      const code = await run.exited

      expect(text, run.output()).toBe(
        `heartbeat: webhooks FAILED failed: could not ask the provider about 1 of 1 payments (${orderNumber}): no answer in 30 s`,
      )
      expect(provider.accepted()).toBeGreaterThan(0)
      expect(told(received)).toEqual([
        { key: 'heartbeat.store', state: 'firing', severity: 'critical', signed: true },
        { key: 'heartbeat.webhooks', state: 'firing', severity: 'warning', signed: true },
      ])
      const waited = at - received.requests[0]!.at
      expect(waited).toBeGreaterThan(0)
      expect(waited).toBeLessThan(35_000)
      expect(code).toBe(1)
      expect(await recordedRuns(db)).toEqual(['store failed', 'webhooks failed'])
    },
    RUN_MS + 10_000,
  )
})

describe('a custom payments provider', () => {
  /** A project of the store's heartbeat whose config module opens with `adapter`, the source of its payments adapter. */
  function customShop(adapter: string[], options: HeartbeatOptions = {}): StoreProject {
    const settings = { ...options, payments: { provider: 'custom' } }
    const shop = project(settings)
    writeFileSync(
      join(shop.dir, 'nymbal.config.ts'),
      [...adapter, `export default ${JSON.stringify(heartbeatConfig(store.port, settings))}`].join(
        '\n',
      ),
    )
    return shop
  }

  /** What one run in this process told: its exit, its webhooks lines and the rows it recorded. */
  async function ran(shop: StoreProject, db: string) {
    const result = await runInProcess(['heartbeat'], { cwd: shop.dir, env: runEnv(db) })
    return {
      said: said(result),
      code: result.code,
      webhooks: linesOf(result).filter((l) => WEBHOOKS.test(l)),
      runs: await recordedRuns(db),
    }
  }

  // Kills: a webhook that lands while the provider is being asked reported as money lost on a healthy store, and a
  // re-read that clears an order whose webhook never came.
  it(
    'an order its webhook confirms while the provider is asked is not reported and pushes nothing; one still pending beside it is reported alone',
    async () => {
      const received = await startNotificationReceiver()
      const wait = settling.ms
      settling.ms = 50
      try {
        const shop = customShop(
          [
            "import { DatabaseSync } from 'node:sqlite'",
            'export const adapters = { payments: {',
            "  kind: 'payments', providerName: 'settles', producesEvents: [], consumesEvents: [],",
            "  capabilities: () => ['intent', 'webhook'],",
            "  initialize: async () => undefined, healthCheck: async () => ({ status: 'healthy' }),",
            '  getPaymentIntent: async (id: string) => {',
            "    if (id.startsWith('pi_settles')) {",
            '      const db = new DatabaseSync(process.env.NYMBAL_SQLITE_PATH!)',
            '      db.prepare("UPDATE orders SET status = \'confirmed\' WHERE payment_intent_id = ?").run(id)',
            '      db.close()',
            '    }',
            "    return { id, clientSecret: `${id}_secret`, amountMinor: 1200, currency: 'GBP', status: 'succeeded' }",
            '  },',
            '} }',
          ],
          { notifications: webhookTo(received) },
        )
        const alone = await ownDatabase(shop)
        await pendingOrder(alone, 'pi_settles_alone')
        const beside = await ownDatabase(shop)
        const settlesBeside = await pendingOrder(beside, 'pi_settles_beside')
        const stuck = await pendingOrder(beside, 'pi_stuck')

        const confirmed = await ran(shop, alone)
        const pushedForConfirmed = received.requests.length
        const reported = await ran(shop, beside)

        expect(confirmed.code, confirmed.said).toBe(0)
        expect(confirmed.webhooks).toEqual([
          expect.stringMatching(/^heartbeat: webhooks ok: no pending payment to check /),
        ])
        expect(confirmed.runs).toEqual(['store ok', 'webhooks ok'])
        expect(pushedForConfirmed).toBe(0)
        expect(reported.code, reported.said).toBe(1)
        expect(reported.webhooks).toEqual([
          expect.stringMatching(
            new RegExp(
              `^heartbeat: webhooks FAILED webhook_silent: 1 of 1 pending orders are paid .*\\(${stuck}\\)`,
            ),
          ),
        ])
        expect(reported.webhooks.join('\n')).not.toContain(settlesBeside)
        expect(told(received)).toEqual([
          { key: 'heartbeat.webhooks', state: 'firing', severity: 'critical', signed: true },
        ])
        const [last] = await rowsIn<{ unsettled: string }>(
          beside,
          "SELECT unsettled FROM heartbeat_runs WHERE check_name = 'webhooks'",
        )
        expect(JSON.parse(last!.unsettled)).toEqual([stuck])
      } finally {
        settling.ms = wait
        await received.close()
      }
    },
    RUN_MS,
  )

  // Kills: a provider that delivers no webhooks raising the check, for good, the one run its build fails.
  it(
    'a provider without webhooks whose build fails asks nothing about a pending order and raises nothing',
    async () => {
      const received = await startNotificationReceiver()
      try {
        const shop = customShop(
          [
            'export const adapters = { payments: {',
            "  kind: 'payments', providerName: 'no-webhooks', producesEvents: [], consumesEvents: [],",
            "  capabilities: () => ['intent'],",
            "  initialize: async () => { throw new Error('the key vault is sealed') },",
            "  healthCheck: async () => ({ status: 'down' }),",
            '} }',
          ],
          { notifications: webhookTo(received) },
        )
        const db = await ownDatabase(shop)
        await pendingOrder(db, 'pi_waiting')

        const run = await ran(shop, db)

        expect(run.code, run.said).toBe(0)
        expect(run.webhooks).toEqual([])
        expect(run.runs).toEqual(['store ok'])
        expect(received.requests).toEqual([])
      } finally {
        await received.close()
      }
    },
    RUN_MS,
  )

  // Kills: the store's result waiting on the payments adapter's build when no card is charged.
  it(
    'with no card ids the adapter is built only after the store’s failure is recorded and pushed',
    async () => {
      const received = await startNotificationReceiver()
      try {
        const shop = customShop(
          [
            'export const adapters = { payments: {',
            "  kind: 'payments', providerName: 'announces', producesEvents: [], consumesEvents: [],",
            "  capabilities: () => ['intent', 'webhook'],",
            `  initialize: async () => { await fetch(${JSON.stringify(received.url)}, { method: 'POST', body: 'built' }) },`,
            "  healthCheck: async () => ({ status: 'healthy' }),",
            '} }',
          ],
          { notifications: webhookTo(received), apiUrl: await nowhere() },
        )
        const db = await ownDatabase(shop)

        const run = await ran(shop, db)

        expect(run.code, run.said).toBe(1)
        expect(run.runs).toEqual(['store failed', 'webhooks ok'])
        expect(
          received.requests.map((r) =>
            r.rawBody === 'built' ? 'built' : pushOf(r).notification.key,
          ),
        ).toEqual(['heartbeat.store', 'built'])
      } finally {
        await received.close()
      }
    },
    RUN_MS,
  )
})
