import fc from 'fast-check'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { OrderStatus } from '@nymbalhq/types'
import { InMemoryDocumentStore } from '../../../src/document-store/in-memory.js'
import { createCommandStore, type CommandStore } from '../../../src/db/command-store.js'
import { openHeartbeatRecorder, type HeartbeatRecorder } from '../../../src/heartbeat-recorder.js'
import { createLogger } from '../../../src/logger.js'
import { buildRepositories, type Repositories } from '../../../src/repositories/index.js'
import { kernelConfig, type Dialect } from '../kernel.js'
import { insertOrders } from '../listed-orders.js'
import { writeUnserved } from '../raw.js'
import { migrateTarget } from '../replica.js'
import type { HeartbeatDatabase } from './heartbeat-records.js'

// Which pending orders a heartbeat run asks the payment provider about, read through the recorder the cron run opens:
// the orders the last webhook check left unsettled, however old, then the newest of the last day. One migrated
// database, emptied before each set of orders.

const NOW = new Date('2026-07-14T10:00:00.000Z')
const MINUTE = 60_000
const YOUNGEST = 15 * MINUTE
const OLDEST = 24 * 60 * MINUTE
const LIMIT = 50

const STATUSES: readonly OrderStatus[] = [
  'pending',
  'confirmed',
  'processing',
  'shipped',
  'delivered',
  'cancelled',
]

interface Placed {
  orderNumber: string
  status: OrderStatus
  intent: string | null
  synthetic: boolean
  ageMs: number
}

const asRead = (o: Placed) => ({
  orderNumber: o.orderNumber,
  paymentIntentId: o.intent,
  createdAt: new Date(NOW.getTime() - o.ageMs).toISOString(),
})

/** The orders the check would report on its own: pending at the provider's payment page for a while, within a day. */
const inWindow = (o: Placed) =>
  o.status === 'pending' &&
  o.intent !== null &&
  !o.synthetic &&
  o.ageMs >= YOUNGEST &&
  o.ageMs <= OLDEST

// Half of the ages sit where the window opens and closes, to the millisecond.
const arbAge = fc.oneof(
  fc.integer({ min: 0, max: 3 * OLDEST }),
  fc.integer({ min: YOUNGEST, max: OLDEST }),
  fc.constantFrom(YOUNGEST - 1, YOUNGEST, OLDEST, OLDEST + 1),
)
const arbOrders = fc
  .uniqueArray(
    fc.record({
      status: fc.oneof(
        { weight: 6, arbitrary: fc.constant<OrderStatus>('pending') },
        { weight: 1, arbitrary: fc.constantFrom(...STATUSES) },
      ),
      paid: fc.oneof({ weight: 5, arbitrary: fc.constant(true) }, fc.boolean()),
      synthetic: fc.oneof({ weight: 5, arbitrary: fc.constant(false) }, fc.boolean()),
      ageMs: arbAge,
    }),
    // No two placed at one instant, so newest first is one order.
    { maxLength: 90, size: 'max', selector: (o) => o.ageMs },
  )
  .map((orders) =>
    orders.map(
      ({ status, paid, synthetic, ageMs }, i): Placed => ({
        orderNumber: `NYM-${1000 + i}`,
        status,
        intent: paid ? `pi_${i}` : null,
        synthetic,
        ageMs,
      }),
    ),
  )

/** Runs as the store holds them: `unsettled` picks orders a webhook check could have found, and one that is gone. */
const arbCase = arbOrders.chain((orders) => {
  const findable = orders.filter((o) => o.intent !== null && !o.synthetic).map((o) => o.orderNumber)
  const arbUnsettled = fc.subarray([...findable, 'NYM-GONE'], {
    maxLength: Math.min(findable.length + 1, 12),
  })
  return fc.record({
    orders: fc.constant(orders),
    /** Webhook checks, oldest first; a run of another check follows the last. */
    webhookRuns: fc.array(arbUnsettled, { maxLength: 3 }),
    otherCheck: arbUnsettled,
  })
})

export function heartbeatPendingSuite(
  dialect: Dialect,
  fresh: () => Promise<HeartbeatDatabase>,
): void {
  describe(`the pending orders a heartbeat run asks the provider about (${dialect})`, () => {
    let db: HeartbeatDatabase
    let store: CommandStore
    let repos: Repositories
    let recorder: HeartbeatRecorder

    beforeAll(async () => {
      db = await fresh()
      await migrateTarget(dialect, db.target)
      const storage = dialect === 'sqlite' ? { sqlitePath: db.target } : { postgresUrl: db.target }
      store = createCommandStore(kernelConfig(dialect), storage)
      repos = buildRepositories(store, new InMemoryDocumentStore({ sweepIntervalMs: 0 }))
      recorder = await openHeartbeatRecorder(kernelConfig(dialect), {
        ...storage,
        env: {},
        logger: createLogger({ pretty: false, level: 'silent' }),
      })
    })

    afterAll(async () => {
      await recorder?.close()
      await store?.close()
      await db?.drop()
    })

    const empty = async () => {
      for (const table of ['orders', 'heartbeat_runs']) {
        await writeUnserved(dialect, db.target, `DELETE FROM ${table}`)
      }
    }
    beforeEach(empty)

    const place = (orders: readonly Placed[]) =>
      insertOrders(
        { store, repos },
        orders.map((o) => ({
          orderNumber: o.orderNumber,
          status: o.status,
          createdAt: new Date(NOW.getTime() - o.ageMs),
          ...(o.intent !== null && { paymentIntentId: o.intent }),
          ...(o.synthetic && { source: 'synthetic' as const }),
        })),
      )

    /** One recorded run of a check, `hoursAgo` before now. */
    const ran = (check: 'webhooks' | 'store', hoursAgo: number, unsettled: string[]) =>
      recorder.recordRun({
        check,
        status: unsettled.length === 0 ? 'ok' : 'failed',
        detail: 'what the run said',
        startedAt: new Date(NOW.getTime() - hoursAgo * 60 * MINUTE).toISOString(),
        durationMs: 12,
        unsettled,
      })

    // Kills: an order found paid that drops out once it is a day old, or that comes back from a check before the
    // last; one still pending at its payment page, one from last week, the heartbeat's own or one with no payment
    // reported; and an order asked about twice.
    it(`AC-2: property: the newest webhook check's unsettled orders that are still pending come first, at any age, then the newest 50 others that hold a payment, are not the heartbeat's own and are 15 minutes to 24 hours old (${dialect})`, async () => {
      await fc.assert(
        fc.asyncProperty(arbCase, async ({ orders, webhookRuns, otherCheck }) => {
          await empty()
          await place(orders)
          for (const [i, unsettled] of webhookRuns.entries()) {
            await ran('webhooks', webhookRuns.length - i, unsettled)
          }
          await ran('store', 0, otherCheck)
          const last = webhookRuns.at(-1) ?? []
          const followed = orders.filter(
            (o) => o.status === 'pending' && last.includes(o.orderNumber),
          )
          const others = orders
            .filter((o) => inWindow(o) && !followed.includes(o))
            .sort((a, b) => a.ageMs - b.ageMs)

          const read = await recorder.pendingPayments(NOW)

          const byNumber = (a: { orderNumber: string }, b: { orderNumber: string }) =>
            a.orderNumber < b.orderNumber ? -1 : 1
          expect(read.slice(0, followed.length).sort(byNumber)).toEqual(
            followed.map(asRead).sort(byNumber),
          )
          expect(read.slice(followed.length)).toEqual(others.slice(0, LIMIT).map(asRead))
        }),
        {
          numRuns: dialect === 'sqlite' ? 60 : 15,
          // A failure over ninety orders shrinks for minutes; the smallest found by then is told.
          interruptAfterTimeLimit: 15_000,
        },
      )
    }, 60_000)

    // Kills: a page of the newest 50 read once, which orders that never got as far as a payment fill; and followed
    // orders taking the place of new ones.
    it(`AC-2: of 60 pending orders in the window whose 15 newest hold no payment, the read gives the 45 others, newest first; with 10 more and two orders to follow, those two and then the newest 50 others (${dialect})`, async () => {
      const at = (i: number, intent: string | null, ageMs = YOUNGEST + (i + 1) * MINUTE) => ({
        orderNumber: `NYM-${2000 + i}`,
        status: 'pending' as const,
        intent,
        synthetic: false,
        ageMs,
      })
      const orders = Array.from({ length: 60 }, (_, i) => at(i, i < 15 ? null : `pi_${i}`))
      await place(orders)

      const read = await recorder.pendingPayments(NOW)
      const older = Array.from({ length: 10 }, (_, i) => at(60 + i, `pi_${60 + i}`))
      const lastWeek = at(70, 'pi_70', 7 * OLDEST)
      await place([...older, lastWeek])
      const recent = orders[15]!
      await ran('webhooks', 1, [lastWeek.orderNumber, recent.orderNumber])
      const more = await recorder.pendingPayments(NOW)

      expect(read).toEqual(orders.slice(15).map(asRead))
      expect(
        more
          .slice(0, 2)
          .map((o) => o.orderNumber)
          .sort(),
      ).toEqual([recent.orderNumber, lastWeek.orderNumber].sort())
      expect(more.slice(2)).toEqual([...orders.slice(16), ...older.slice(0, 6)].map(asRead))
    })
  })
}
