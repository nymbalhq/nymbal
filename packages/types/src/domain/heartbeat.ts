import type { NotificationSeverity, NotificationState } from './notification.js'

/** Where the store check stopped. */
export type StoreStep = 'health' | 'home' | 'product' | 'cart' | 'quote' | 'checkout' | 'order'

/** What one check of a heartbeat run found, as the run prints it and the store records it. */
export interface HeartbeatRun {
  check: 'store' | 'card' | 'webhooks'
  /**
   * `unrecognised`: the store placed a real order for the heartbeat's address. `refund_failed`: a charge was captured
   * and is not known to be refunded in full, so money may be left on the card. `webhook_silent`: the provider holds
   * money for orders still pending here.
   */
  status:
    | 'ok'
    | 'failed'
    | 'unrecognised'
    | 'card_refused'
    | 'key_refused'
    | 'provider_unreachable'
    | 'refund_failed'
    | 'webhook_silent'
  /** The store check's step that failed. */
  step?: StoreStep
  detail: string
  startedAt: string
  durationMs: number
  /** The store check's order. */
  orderNumber?: string
  /** The card check's payment, when the provider holds one. */
  paymentId?: string
  /** How the provider answered the card check's refund, when it is ok. */
  refund?: 'succeeded' | 'pending'
  /**
   * Order numbers a check found unsettled; recorded as given. The webhook check's: every order it found paid at the
   * provider or could not ask about.
   */
  unsettled?: string[]
}

/** A recorded run, as the admin's Heartbeat report lists it. */
export interface HeartbeatRunRow extends HeartbeatRun {
  id: string
}

/** A notification the store raised, and where each of its channels stands. */
export interface StoreNotificationRow {
  id: string
  key: string
  state: NotificationState
  severity: NotificationSeverity
  title: string
  summary: string
  occurredAt: string
  status: 'pending' | 'delivered' | 'failed' | 'superseded'
  attempts: number
  lastError: string | null
  channels: Array<{ channel: string; state: 'pending' | 'delivered' | 'refused' }>
}

/** `GET /api/admin/heartbeat`: what the heartbeat recorded and what the store told its merchant. */
export interface HeartbeatReport {
  /** `features.heartbeat`. */
  enabled: boolean
  /** One per check that has a run, by name: its newest run and when it last passed. */
  checks: Array<{ check: string; last: HeartbeatRunRow; lastOkAt: string | null }>
  /** The newest 100, by `startedAt` then `id`, newest first. */
  runs: HeartbeatRunRow[]
  /** The newest 50, by when each was written, newest first. */
  notifications: StoreNotificationRow[]
  /** The configured push provider, and the addresses the store can mail. */
  channels: { provider: string; email: string[] }
}

/** How one channel took a test notification. */
export interface NotificationTestChannel {
  channel: string
  delivered: boolean
  detail?: string
}
