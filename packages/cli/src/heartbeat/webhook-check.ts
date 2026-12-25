import { outgoingText, type PendingPayment } from '@nymbalhq/platform'
import { errorText, type PaymentsAdapter } from '@nymbalhq/types'
import { timed, type HeartbeatResult } from './result.js'

// The webhook check: the provider is asked about each pending order's payment, one at a time, within one budget for
// the whole check. An order paid there and pending here is a webhook that never arrived or was not applied. An order
// the provider could not be asked about is unread, never fine, so the check clears only on an answer. A webhook can land
// while the provider is asked, so once an order is found paid the pending orders are read again, after a moment for one
// still in flight, and an order no longer pending is not reported.

const BUDGET_MS = 30_000
const NAMED = 5

/** How long a webhook already sent may take to be applied before the pending orders are read again; a test shortens it. */
export const settling = { ms: 5_000 }

/** Up to five order numbers, then how many more. */
function named(orders: readonly PendingPayment[]): string {
  const first = orders.slice(0, NAMED).map((o) => o.orderNumber)
  const more = orders.length > NAMED ? `, and ${orders.length - NAMED} more` : ''
  return `(${first.join(', ')}${more})`
}

class OutOfTime extends Error {}

/** `work`, or an OutOfTime rejection once `ms` have passed. */
async function within<T>(ms: number, work: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new OutOfTime()), ms)
  })
  try {
    return await Promise.race([work(), late])
  } finally {
    clearTimeout(timer)
  }
}

export interface WebhookCheckOptions {
  budgetMs?: number
  /** The orders pending now, read again when some order is found paid; undefined when they could not be read. */
  stillPending?: () => Promise<readonly PendingPayment[] | undefined>
}

/** Never rejects: a lookup that threw, had no answer within the budget or was never made is unread. */
export async function runWebhookCheck(
  asked: readonly PendingPayment[],
  payments: Pick<PaymentsAdapter, 'getPaymentIntent'>,
  options: WebhookCheckOptions = {},
): Promise<HeartbeatResult> {
  const finish = timed('webhooks')
  const budgetMs = options.budgetMs ?? BUDGET_MS
  const deadline = Date.now() + budgetMs
  let paid: PendingPayment[] = []
  let unread: PendingPayment[] = []
  let pending = asked
  let firstError: string | undefined

  for (const [i, order] of asked.entries()) {
    const left = deadline - Date.now()
    if (left <= 0) {
      unread.push(...asked.slice(i))
      break
    }
    try {
      const intent = await within(left, () => payments.getPaymentIntent(order.paymentIntentId))
      if (intent.status === 'succeeded') paid.push(order)
    } catch (error) {
      if (error instanceof OutOfTime) {
        unread.push(...asked.slice(i))
        break
      }
      unread.push(order)
      firstError ??= outgoingText(errorText(error))
        .replace(/\s*\n\s*/g, ' ')
        .trim()
    }
  }

  if (paid.length > 0 && options.stillPending !== undefined) {
    await new Promise((resolve) => setTimeout(resolve, settling.ms))
    const again = await options.stillPending()
    if (again !== undefined) {
      const held = new Set(again.map((o) => o.orderNumber))
      const kept = (orders: readonly PendingPayment[]) =>
        orders.filter((o) => held.has(o.orderNumber))
      pending = kept(asked)
      paid = kept(paid)
      unread = kept(unread)
    }
  }

  const p = pending.length
  // The unread first, so the next run asks them before a long list of paid orders can use up its budget.
  const unsettled = [...unread, ...paid].map((o) => o.orderNumber)
  if (paid.length > 0) {
    // Newest first, so an order paid since the last alert is among those named.
    const newest = paid.toSorted((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    return finish(
      'webhook_silent',
      `${paid.length} of ${p} pending orders are paid at the provider and still pending here ${named(newest)}: ` +
        "its webhooks are not arriving or not being applied. Fix the endpoint and replay them from the provider's " +
        `dashboard. If an order's history reads "captured payment not applied", refund it at the provider, then ` +
        'cancel the order',
      { unsettled, paid: newest.map((o) => o.orderNumber) },
    )
  }
  if (unread.length > 0) {
    const why = firstError ?? `no answer in ${budgetMs / 1000} s`
    return finish(
      'failed',
      `could not ask the provider about ${unread.length} of ${p} payments ${named(unread)}: ${why}`,
      { unsettled },
    )
  }
  return finish(
    'ok',
    p === 0
      ? 'no pending payment to check'
      : `${p} pending payments checked, none paid at the provider`,
    { unsettled: [] },
  )
}
