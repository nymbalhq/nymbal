import type { StoreNotificationRow } from '@nymbalhq/types'

const STATUS_WORDS: Record<string, string> = {
  ok: 'OK',
  failed: 'Failed',
  unrecognised: 'Not recognised',
  card_refused: 'Card refused',
  key_refused: 'Key refused',
  provider_unreachable: 'Provider unreachable',
  refund_failed: 'Refund failed',
  webhook_silent: 'Paid, not applied',
}

/** A run's status in words; one this admin does not know, as the server wrote it. */
export function statusWords(status: string): string {
  return STATUS_WORDS[status] ?? status
}

const CHECK_LABELS: Record<string, string> = {
  store: 'Store check',
  card: 'Card check',
  webhooks: 'Payment webhooks',
}

export function checkLabel(check: string): string {
  return CHECK_LABELS[check] ?? check
}

/** Seconds to the tenth: 1234 ms is 1.2 s. */
export function formatDuration(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`
}

/** The native provider writes to the server log: a row only it took reached nobody. */
export const LOGGED_ONLY = 'Written to the server log'

/** Mirrors the notifier's attempt limit. */
const MAX_ATTEMPTS = 6

/** Whether a notification reached anybody, and if not, where it stands. */
export function deliveryWords(row: StoreNotificationRow): string {
  switch (row.status) {
    case 'delivered':
      return row.channels.length > 0 && row.channels.every((c) => c.channel === 'native')
        ? LOGGED_ONLY
        : 'Delivered'
    case 'pending':
      return `Pending, attempt ${row.attempts} of ${MAX_ATTEMPTS}`
    case 'failed':
      return row.lastError === null ? 'Failed' : `Failed: ${row.lastError}`
    case 'superseded':
      return 'Replaced by a later one'
    default:
      return String(row.status)
  }
}
