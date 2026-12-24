import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { HeartbeatRun, PaymentIntent, PaymentStatus } from '@nymbalhq/types'
import { runWebhookCheck } from './index.js'
import { settling } from './webhook-check.js'

// The heartbeat's webhook check at the payments adapter, with a provider the test scripts: each pending order's intent
// answers a status, throws, or never answers. A paid order is reported before anything else, an order the provider
// could not be asked about is never fine, and the whole check has one time budget.

interface Pending {
  orderNumber: string
  paymentIntentId: string
  createdAt: string
}

type Answer = PaymentStatus | { throws: string } | 'hangs'

const UNPAID: readonly PaymentStatus[] = [
  'requires_payment_method',
  'requires_confirmation',
  'requires_action',
  'processing',
  'requires_capture',
  'cancelled',
  'failed',
]
const arbUnpaid = fc.constantFrom(...UNPAID)
const arbThrows = fc.record({
  throws: fc.stringMatching(/^[a-z]{3,12} [a-z]{3,12}$/).map((s) => `provider: ${s}`),
})
const arbAnswer: fc.Arbitrary<Answer> = fc.oneof(
  { weight: 4, arbitrary: arbUnpaid },
  { weight: 2, arbitrary: fc.constant('succeeded' as const) },
  { weight: 2, arbitrary: arbThrows },
)

const pendingOrders = (n: number): Pending[] =>
  Array.from({ length: n }, (_, i) => ({
    orderNumber: `NYM-${1000 + i}`,
    paymentIntentId: `pi_${i}`,
    createdAt: new Date(Date.UTC(2026, 6, 14, 10) - i * 60_000).toISOString(),
  }))

/** A provider that answers each intent as `answers` says, after `afterMs`, and keeps what it was asked. */
function provider(answers: readonly Answer[], afterMs = 0) {
  const seen = { asked: [] as string[], open: 0, mostOpen: 0 }
  const payments = {
    async getPaymentIntent(id: string): Promise<PaymentIntent> {
      seen.asked.push(id)
      seen.open += 1
      seen.mostOpen = Math.max(seen.mostOpen, seen.open)
      const answer = answers[Number(id.slice('pi_'.length))]!
      if (answer === 'hangs') return new Promise<never>(() => {})
      if (afterMs > 0) await new Promise((resolve) => setTimeout(resolve, afterMs))
      seen.open -= 1
      if (typeof answer === 'object') throw new Error(answer.throws)
      return {
        id,
        clientSecret: `${id}_secret`,
        amountMinor: 1200,
        currency: 'GBP',
        status: answer,
      }
    },
  }
  return { payments, seen }
}

/** Up to five of the orders, then how many more: how a line names them. */
const named = (orders: readonly Pending[]): string => {
  const first = orders.slice(0, 5).map((o) => o.orderNumber)
  return `(${first.join(', ')}${orders.length > 5 ? `, and ${orders.length - 5} more` : ''})`
}

/** What the check must find: an intent past the first that hangs is never asked about. */
function expected(pending: readonly Pending[], answers: readonly Answer[], budgetMs: number) {
  const hangsAt = answers.indexOf('hangs')
  const isUnread = (i: number) => typeof answers[i] === 'object' || (hangsAt >= 0 && i >= hangsAt)
  const unread = pending.filter((_, i) => isUnread(i))
  const paid = pending.filter((_, i) => !isUnread(i) && answers[i] === 'succeeded')
  const unsettled = [...paid, ...unread].map((o) => o.orderNumber).sort()
  const p = pending.length
  if (paid.length > 0) {
    return {
      status: 'webhook_silent',
      detail: `${paid.length} of ${p} pending orders are paid at the provider and still pending here ${named(paid)}: its webhooks are not arriving or not being applied. Fix the endpoint and replay them from the provider's dashboard. If an order's history reads "captured payment not applied", refund it at the provider, then cancel the order`,
      unsettled,
    }
  }
  if (unread.length > 0) {
    const threw = answers
      .slice(0, hangsAt < 0 ? p : hangsAt)
      .find((a): a is { throws: string } => typeof a === 'object')
    const why = threw?.throws ?? `no answer in ${budgetMs / 1000} s`
    return {
      status: 'failed',
      detail: `could not ask the provider about ${unread.length} of ${p} payments ${named(unread)}: ${why}`,
      unsettled,
    }
  }
  return {
    status: 'ok',
    detail:
      p === 0
        ? 'no pending payment to check'
        : `${p} pending payments checked, none paid at the provider`,
    unsettled,
  }
}

const found = (run: HeartbeatRun) => ({
  status: run.status as string,
  detail: run.detail,
  unsettled: [...(run.unsettled ?? ['the run has no unsettled list'])].sort(),
})

describe('AC-1: what the webhook check reports', () => {
  // Kills: a paid order missed or lost behind an unread one, a payment still processing reported as paid, a lookup
  // that threw passing as fine, and a list of orders that is not the ones found.
  it('AC-1: property: paid orders give webhook_silent, else unread ones give failed, else ok; each names exactly its orders, the first five and then how many more, and unsettled holds the paid and the unread', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(arbAnswer, { maxLength: 16 }), async (answers) => {
        const pending = pendingOrders(answers.length)
        const { payments, seen } = provider(answers)

        const run = await runWebhookCheck(pending, payments)

        expect(run.check).toBe('webhooks')
        expect(found(run)).toEqual(expected(pending, answers, 30_000))
        expect(seen.asked).toEqual(pending.map((o) => o.paymentIntentId))
      }),
      { numRuns: 300 },
    )
  })

  // Kills: a provider that hangs holding the run for good, hiding a paid order already found, or passing as fine the
  // orders nobody asked about.
  it('AC-1: property: with one that never answers, the check ends within its budget and a second, and that order and every later one are unread', async () => {
    const budgetMs = 250
    const arbHanging = fc
      .tuple(fc.array(arbAnswer, { maxLength: 7 }), fc.array(arbAnswer, { maxLength: 7 }))
      .map(([before, after]): Answer[] => [...before, 'hangs', ...after])
    await fc.assert(
      // Several at once: each waits out its budget.
      fc.asyncProperty(fc.array(arbHanging, { minLength: 12, maxLength: 12 }), async (cases) => {
        await Promise.all(
          cases.map(async (answers) => {
            const pending = pendingOrders(answers.length)
            const { payments, seen } = provider(answers)
            const started = performance.now()

            const run = await runWebhookCheck(pending, payments, { budgetMs })

            expect(performance.now() - started).toBeLessThan(budgetMs + 1000)
            expect(found(run)).toEqual(expected(pending, answers, budgetMs))
            expect(seen.asked).toEqual(
              pending.slice(0, answers.indexOf('hangs') + 1).map((o) => o.paymentIntentId),
            )
          }),
        )
      }),
      { numRuns: 4, endOnFailure: true },
    )
  })

  // Kills: a budget for each lookup instead of the whole check, so a slow provider holds the run for many of them; and
  // lookups sent all at once.
  it('AC-1: a provider slow on every lookup is asked one at a time, in order, until the budget has passed for them all, and the rest are unread', async () => {
    const budgetMs = 250
    const pending = pendingOrders(20)
    const { payments, seen } = provider(
      Array.from({ length: 20 }, () => 'processing'),
      100,
    )
    const started = performance.now()

    const run = await runWebhookCheck(pending, payments, { budgetMs })

    expect(performance.now() - started).toBeLessThan(budgetMs + 1000)
    const read = pending.length - (run.unsettled ?? []).length
    expect(read).toBeLessThan(budgetMs / 100)
    expect(found(run)).toEqual({
      status: 'failed',
      detail: `could not ask the provider about ${20 - read} of 20 payments ${named(pending.slice(read))}: no answer in 0.25 s`,
      unsettled: pending.slice(read).map((o) => o.orderNumber),
    })
    expect(seen.mostOpen).toBe(1)
    expect(seen.asked).toEqual(pending.slice(0, seen.asked.length).map((o) => o.paymentIntentId))
    expect(seen.asked.length - read).toBeLessThanOrEqual(1)
  })
})

describe('AC-3: which orders the webhook check says are paid', () => {
  const wait = settling.ms
  beforeAll(() => {
    settling.ms = 0
  })
  afterAll(() => {
    settling.ms = wait
  })

  /** Orders, what the provider answers of each, and whether its webhook lands before the orders are read again. */
  const arbHeld = (answer: fc.Arbitrary<Answer>) =>
    fc.array(
      // A few minutes for up to sixteen orders, so some share one.
      fc.record({ minute: fc.integer({ min: 0, max: 11 }), answer, settles: fc.boolean() }),
      { maxLength: 16 },
    )
  const arbPending = fc.oneof(
    {
      weight: 3,
      arbitrary: arbHeld(fc.oneof(fc.constant('succeeded' as const), arbAnswer)),
    },
    { weight: 1, arbitrary: arbHeld(fc.oneof(arbUnpaid, arbThrows)) },
  )

  // Kills: an unread order counted as told, so never told once it is paid; an order whose webhook landed meanwhile
  // reported as paid; a second alert naming the same five orders as the first; many paid orders asked first next time,
  // so an unread one never is.
  it('AC-3: property: for orders of any age in any order, paid holds exactly the orders reported paid and is there only on webhook_silent, the line names the five newest of them and counts the rest, and unsettled puts the unread before the paid', async () => {
    await fc.assert(
      fc.asyncProperty(
        arbPending,
        fc.constantFrom('read again', 'not read again'),
        async (held, reread) => {
          const pending = held.map(({ minute }, i) => ({
            orderNumber: `NYM-${1000 + i}`,
            paymentIntentId: `pi_${i}`,
            createdAt: new Date(Date.UTC(2026, 6, 14, 10, minute)).toISOString(),
          }))
          const { payments } = provider(held.map((h) => h.answer))

          const run = await runWebhookCheck(pending, payments, {
            stillPending: async () =>
              reread === 'read again' ? pending.filter((_, i) => !held[i]!.settles) : undefined,
          })

          const anyPaid = held.some((h) => h.answer === 'succeeded')
          const left = (i: number) =>
            !(anyPaid && reread === 'read again') || held[i]!.settles === false
          const numbers = (orders: readonly Pending[]) => orders.map((o) => o.orderNumber).sort()
          const paid = pending.filter((_, i) => held[i]!.answer === 'succeeded' && left(i))
          const unread = pending.filter((_, i) => typeof held[i]!.answer === 'object' && left(i))
          const newestFirst = paid.toSorted(
            (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt),
          )
          const status = paid.length > 0 ? 'webhook_silent' : unread.length > 0 ? 'failed' : 'ok'
          expect(run.status).toBe(status)
          expect(run.paid?.toSorted()).toEqual(paid.length > 0 ? numbers(paid) : undefined)
          const named5 = status === 'webhook_silent' ? newestFirst : unread
          expect(/\(.*?\)/.exec(run.detail)?.[0]).toBe(status === 'ok' ? undefined : named(named5))
          const unsettled = run.unsettled ?? []
          expect(unsettled.slice(0, unread.length).sort()).toEqual(numbers(unread))
          expect(unsettled.slice(unread.length).sort()).toEqual(numbers(paid))
        },
      ),
      { numRuns: 400 },
    )
  })
})
