/** How much a notification asks of the merchant, in rising order. */
export type NotificationSeverity = 'info' | 'warning' | 'critical'

/** `firing` while what it names is wrong; `resolved` once it is right again. */
export type NotificationState = 'firing' | 'resolved'

/** What the store tells its merchant: one thing that went wrong, or came right. */
export interface Notification {
  /** Kept across retries, so a receiver can drop a repeat. */
  id: string
  /** What is wrong, stable across runs: `heartbeat.store`, `heartbeat.card`. */
  key: string
  state: NotificationState
  severity: NotificationSeverity
  /** At most 120 characters. */
  title: string
  /** At most 1000 characters. */
  summary: string
  /** The producer: `heartbeat`. */
  source: string
  /** ISO 8601. */
  occurredAt: string
  data: Record<string, string | number | boolean>
}

/** One push: the notification and the store it is about. */
export interface NotificationDelivery {
  notification: Notification
  store: { name: string; url?: string }
}

/** How a channel answered one push. `delivered` implies not `retryable`. */
export interface NotifyResult {
  delivered: boolean
  retryable: boolean
  providerRef?: string
  /** A status or an error code (`503`, `ECONNREFUSED`, `timeout`); never a URL or a secret. */
  detail?: string
}
