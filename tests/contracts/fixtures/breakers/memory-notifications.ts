import type { NotificationDelivery, NotificationsAdapter, NotifyResult } from '@nymbalhq/types'

// An in-memory notifications provider that takes every push, or, with one defect, breaks what the suite holds it to.

export function memoryNotifications(
  notify: (delivery: NotificationDelivery) => Promise<NotifyResult> = async () => ({
    delivered: true,
    retryable: false,
  }),
): NotificationsAdapter {
  return {
    kind: 'notifications',
    providerName: 'memory-notifications',
    producesEvents: [],
    consumesEvents: [],
    capabilities: () => ['push'],
    initialize: async () => undefined,
    healthCheck: async () => ({ status: 'healthy' }),
    notify,
  }
}
