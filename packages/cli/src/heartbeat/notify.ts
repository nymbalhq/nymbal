import type { RaiseInput } from '@nymbalhq/platform'
import type { HeartbeatRun, NotificationSeverity } from '@nymbalhq/types'
import type { HeartbeatResult } from './result.js'

// What a check's result says to the merchant: ok resolves the check's key; anything else raises it, as an outage or as
// something to look at. Whether it is sent is the notifier's.

/** A recovery to tell, of the key a check raises. */
export interface HeartbeatResolve {
  resolve: true
  key: string
  title: string
  summary: string
  source: string
}

const SEVERITY: Record<Exclude<HeartbeatRun['status'], 'ok'>, NotificationSeverity> = {
  failed: 'critical',
  provider_unreachable: 'critical',
  key_refused: 'critical',
  refund_failed: 'critical',
  // Orders paid at the provider and pending here: money taken, nothing confirmed.
  webhook_silent: 'critical',
  // A real order placed every run, or a card the issuer declined: to look at, not an outage.
  unrecognised: 'warning',
  card_refused: 'warning',
}

/** Where a check's status is raised otherwise. */
const CHECK_SEVERITY: Partial<Record<HeartbeatRun['check'], Partial<typeof SEVERITY>>> = {
  // The provider could not be asked about pending payments, which says nothing about money.
  webhooks: { failed: 'warning' },
}

export function notificationFor(result: HeartbeatResult): HeartbeatResolve | RaiseInput {
  const key = `heartbeat.${result.check}`
  const said = { key, summary: result.detail, source: 'heartbeat' }
  if (result.status === 'ok') {
    return { resolve: true, ...said, title: `The ${result.check} check passed` }
  }
  return {
    ...said,
    title: `The ${result.check} check failed: ${result.status.replaceAll('_', ' ')}`,
    severity: CHECK_SEVERITY[result.check]?.[result.status] ?? SEVERITY[result.status],
    occurredAt: new Date(result.startedAt),
    data: {
      check: result.check,
      status: result.status,
      ...(result.step !== undefined && { step: result.step }),
      ...(result.orderNumber !== undefined && { orderNumber: result.orderNumber }),
      ...(result.paymentId !== undefined && { paymentId: result.paymentId }),
    },
    ...(result.paid !== undefined && { subjects: result.paid }),
  }
}
