import type { HttpAdapter } from '@nymbalhq/types'
import type { NewsletterService } from '../services/newsletter-service.js'
import { ok, renderError } from './envelope.js'
import { requireRole } from './role-middleware.js'

export interface RegisterNewsletterRoutesDeps {
  newsletter: NewsletterService
}

export function registerNewsletterRoutes(
  adapter: HttpAdapter,
  deps: RegisterNewsletterRoutesDeps,
): void {
  const { newsletter } = deps

  adapter.registerRoute('POST', '/api/newsletter/subscribe', async (ctx) => {
    try {
      const origin = ctx.headers['origin']
      const answer = await newsletter.subscribe({
        email: (ctx.body as { email: string }).email,
        origin: Array.isArray(origin) ? undefined : origin,
      })
      return ok(answer, undefined, 202)
    } catch (err) {
      return renderError(err, ctx.logger)
    }
  })

  // The token in the body is the credential, and the storefront pages post it from their servers, which hold no CSRF
  // cookie.
  adapter.registerRoute(
    'POST',
    '/api/newsletter/confirm',
    async (ctx) => {
      try {
        return ok(await newsletter.confirm((ctx.body as { token: string }).token))
      } catch (err) {
        return renderError(err, ctx.logger)
      }
    },
    { csrf: false },
  )

  adapter.registerRoute(
    'POST',
    '/api/newsletter/unsubscribe',
    async (ctx) => {
      try {
        return ok(await newsletter.unsubscribe((ctx.body as { token: string }).token))
      } catch (err) {
        return renderError(err, ctx.logger)
      }
    },
    { csrf: false },
  )

  adapter.registerRoute(
    'GET',
    '/api/admin/newsletter',
    requireRole('admin', async (ctx) => {
      try {
        return ok({ subscribers: await newsletter.subscribers() })
      } catch (err) {
        return renderError(err, ctx.logger)
      }
    }),
  )
}
