import type { HeartbeatReport, HttpAdapter, StoreNotificationRow } from '@nymbalhq/types'
import type { NymbalConfig } from '@nymbalhq/config'
import type { Repositories } from '../repositories/index.js'
import type { NotificationRecord } from '../repositories/notification.js'
import type { Notifier } from '../notifications/notifier.js'
import { audit } from '../audit/audit.js'
import { ok, renderError } from './envelope.js'
import { requireRole } from './role-middleware.js'

export interface RegisterAdminHeartbeatRoutesDeps {
  config: NymbalConfig
  repos: Repositories
  notifier: Notifier
}

const RUNS_MAX = 100
const NOTIFICATIONS_MAX = 50

function listed(row: NotificationRecord): StoreNotificationRow {
  return {
    id: row.id,
    key: row.key,
    state: row.state,
    severity: row.severity,
    title: row.title,
    summary: row.summary,
    occurredAt: row.occurredAt,
    status: row.status,
    attempts: row.attempts,
    lastError: row.lastError,
    channels: Object.entries(row.channels).map(([channel, state]) => ({ channel, state })),
  }
}

export function registerAdminHeartbeatRoutes(
  adapter: HttpAdapter,
  deps: RegisterAdminHeartbeatRoutesDeps,
): void {
  const { config, repos, notifier } = deps

  adapter.registerRoute(
    'GET',
    '/api/admin/heartbeat',
    requireRole('admin', async (ctx) => {
      try {
        const report = await repos.heartbeatRun.store.read(
          async (tx): Promise<HeartbeatReport> => ({
            enabled: config.features.heartbeat,
            checks: await repos.heartbeatRun.checks(tx),
            runs: await repos.heartbeatRun.listNewest(tx, RUNS_MAX),
            notifications: (await repos.notification.listNewest(tx, NOTIFICATIONS_MAX)).map(listed),
            channels: { provider: notifier.channels.provider, email: [...notifier.channels.email] },
          }),
        )
        return ok(report)
      } catch (err) {
        return renderError(err, ctx.logger)
      }
    }),
  )

  adapter.registerRoute(
    'POST',
    '/api/admin/notifications/test',
    requireRole('admin', async (ctx) => {
      try {
        const channels = await notifier.test()
        // After the send, in a transaction of its own: no transaction is held across the channels' round trips, and an
        // unkeyed request still leaves its audit entry (a keyed one's is appended by its key).
        await repos.heartbeatRun.store.transaction(async () => audit.note('notification.test'))
        return ok({ channels })
      } catch (err) {
        return renderError(err, ctx.logger)
      }
    }),
  )
}
