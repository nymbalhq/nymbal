import type { EmailAdapter, HttpAdapter } from '@nymbalhq/types'
import type { NymbalConfig } from '@nymbalhq/config'
import type { AuthService } from '../services/auth-service.js'
import { emailDelivers } from '../services/index.js'
import { fail, ok, renderError } from './envelope.js'
import { requireRole } from './role-middleware.js'

export interface RegisterAdminAdminsRoutesDeps {
  config: NymbalConfig
  auth: AuthService
  email: EmailAdapter
}

/** The store's admins: listed, one added by email (mailed a link to set a password), one removed. */
export function registerAdminAdminsRoutes(
  adapter: HttpAdapter,
  deps: RegisterAdminAdminsRoutesDeps,
): void {
  const { config, auth, email } = deps

  adapter.registerRoute(
    'GET',
    '/api/admin/admins',
    requireRole('admin', async (ctx) => {
      try {
        const admins = await auth.listAdmins()
        const caller = ctx.auth?.userId
        return ok({
          admins: admins.map((a) => ({ id: a.id, email: a.email, you: a.id === caller })),
        })
      } catch (err) {
        return renderError(err, ctx.logger)
      }
    }),
  )

  adapter.registerRoute(
    'POST',
    '/api/admin/admins',
    requireRole('admin', async (ctx) => {
      try {
        // Add replaces the person's password, so it is refused where the link that sets a new one cannot be mailed.
        if (!emailDelivers(email)) {
          return fail(
            'admins.mail_not_set_up',
            'This store sends no email, so the link to set a password cannot reach them. Set up an email provider, or run `nymbal admin add <email>` on the server with NYMBAL_ADMIN_PASSWORD set.',
            409,
          )
        }
        if (config.store.url === undefined) {
          return fail(
            'admins.store_url_unset',
            'store.url is not set, so the mailed link would have no shop to open. Set store.url in nymbal.config.ts and restart the store.',
            409,
          )
        }
        const { email: address } = ctx.body as { email: string }
        const added = await auth.addAdmin(address, { actorId: ctx.auth!.userId! })
        return ok({ id: added.id, email: added.email }, undefined, 201)
      } catch (err) {
        return renderError(err, ctx.logger)
      }
    }),
  )

  adapter.registerRoute(
    'DELETE',
    '/api/admin/admins/:id',
    requireRole('admin', async (ctx) => {
      try {
        const removed = await auth.removeAdmin(ctx.auth!.userId!, ctx.params.id!)
        return ok({ id: removed.id })
      } catch (err) {
        return renderError(err, ctx.logger)
      }
    }),
  )
}
