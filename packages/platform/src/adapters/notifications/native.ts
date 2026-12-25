import type { Logger, NotificationsAdapter } from '@nymbalhq/types'
import { noopInitialize, okHealth } from '../base.js'

/** The kernel's own notifications provider: a warning in the store's log, which nobody is paged by. */
export function createNativeNotificationsAdapter(deps: { logger: Logger }): NotificationsAdapter {
  const log = deps.logger.child({ adapter: 'notifications', provider: 'native' })
  return {
    kind: 'notifications',
    providerName: 'native',
    capabilities: () => ['push'],
    producesEvents: [],
    consumesEvents: [],
    initialize: noopInitialize,
    healthCheck: () => okHealth(),
    async notify({ notification: n }) {
      log.warn(
        { id: n.id, key: n.key, state: n.state, severity: n.severity },
        `notification ${n.state} ${n.key}: ${n.title}`,
      )
      return { delivered: true, retryable: false }
    },
  }
}
