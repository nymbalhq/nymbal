import type { Logger } from '@nymbalhq/types'
import { withoutQueryParams } from '../db/query-error.js'
import type { Notifier } from '../notifications/notifier.js'
import type { SweeperHandle } from './inventory-reservation-sweeper.js'

export interface NotificationSweeperDeps {
  notifier: Notifier
  logger: Logger
  intervalMs?: number
}

/**
 * Delivers the notifications that are due: retries of the store's own, and those a `nymbal heartbeat` run wrote and
 * could not deliver before it ended. Each attempt is claimed, so replicas and the cron run never send one twice.
 */
export function startNotificationSweeper(deps: NotificationSweeperDeps): SweeperHandle {
  const intervalMs = deps.intervalMs ?? 15_000
  const logger = deps.logger.child({ sweeper: 'notification' })
  let running = false

  async function tick(): Promise<void> {
    if (running) return
    running = true
    try {
      await deps.notifier.deliverDue()
    } catch (err) {
      // A failed statement's bound values hold the channels, so the addresses.
      logger.error(
        { err: withoutQueryParams(err) },
        'notification sweep failed; what is due stays due for the next run',
      )
    } finally {
      running = false
    }
  }

  const handle = setInterval(() => void tick(), intervalMs)
  handle.unref()
  return {
    tick,
    stop() {
      clearInterval(handle)
    },
  }
}
