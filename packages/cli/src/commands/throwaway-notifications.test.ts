import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { nymbalConfigSchema } from '@nymbalhq/config'
import * as evalCommand from './eval.js'
import { previewConfig } from './preview-config.js'

// A store that a command starts and throws away (a preview, `nymbal verify`, an eval) tells nobody: whatever the
// project's own store pushes to and mails, the throwaway one writes to its log.

const address = fc
  .tuple(fc.stringMatching(/^[a-z][a-z0-9]{0,8}$/), fc.stringMatching(/^[a-z][a-z0-9]{1,8}$/))
  .map(([name, shop]) => `${name}@${shop}.example`)

const project = (notifications: Record<string, unknown>) =>
  nymbalConfigSchema.parse({
    store: { name: 'Shop', currency: 'GBP', locale: 'en-GB', timezone: 'Europe/London' },
    template: 'astro',
    infrastructure: {
      commandStore: 'sqlite',
      documentStore: { provider: 'in-memory' },
      eventBus: { provider: 'in-process' },
    },
    security: { adapter: 'middleware' },
    commerce: {
      payments: { provider: 'native' },
      email: { provider: 'native' },
      reviews: { provider: 'native' },
      search: { provider: 'native' },
      analytics: { provider: 'native' },
      shipping: { provider: 'native' },
      tax: { provider: 'native' },
      ai: { provider: 'none' },
      notifications,
    },
    http: { adapter: 'fastify', port: 3001 },
    deployment: { strategy: 'standard' },
  })

describe('AC-17: a throwaway store tells nobody', () => {
  it('AC-17: whichever provider and addresses the project configures, its preview’s config and its eval’s have the native provider and no address, and the project’s own is untouched', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('webhook', 'custom', 'acme'),
        fc.array(address, { minLength: 1, maxLength: 3 }),
        (provider, email) => {
          const configured = { provider, email, config: { url: 'https://ops.example/hooks/live' } }
          const config = project(configured)

          const preview = previewConfig(config, {
            dir: '/tmp/nymbal-preview-abc123',
            apiPort: 4100,
            storefrontOrigin: null,
            ai: false,
          })
          const evaluated = evalCommand.throwawayConfig(config, config.commerce.ai)

          expect(preview.commerce.notifications).toEqual({ provider: 'native', email: [] })
          expect(evaluated.commerce.notifications).toEqual({ provider: 'native', email: [] })
          expect(config.commerce.notifications).toEqual(configured)
        },
      ),
      { numRuns: 50 },
    )
  })
})
