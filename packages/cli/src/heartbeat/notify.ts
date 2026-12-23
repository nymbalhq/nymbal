import type { RaiseInput } from '@nymbalhq/platform'
import type { HeartbeatRun, NotificationSeverity } from '@nymbalhq/types'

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
  // A real order placed every run, or a card the issuer declined: to look at, not an outage.
  unrecognised: 'warning',
  card_refused: 'warning',
}

export function notificationFor(result: HeartbeatRun): HeartbeatResolve | RaiseInput {
  const key = `heartbeat.${result.check}`
  const said = { key, summary: result.detail, source: 'heartbeat' }
  if (result.status === 'ok') {
    return { resolve: true, ...said, title: `The ${result.check} check passed` }
  }
  return {
    ...said,
    title: `The ${result.check} check failed: ${result.status.replaceAll('_', ' ')}`,
    severity: SEVERITY[result.status],
    occurredAt: new Date(result.startedAt),
    data: {
      check: result.check,
      status: result.status,
      ...(result.step !== undefined && { step: result.step }),
      ...(result.orderNumber !== undefined && { orderNumber: result.orderNumber }),
      ...(result.paymentId !== undefined && { paymentId: result.paymentId }),
    },
  }
}
