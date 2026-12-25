import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import fc from 'fast-check'
import { afterAll, describe, expect, it } from 'vitest'
import { ADAPTER_CATALOGUE, BUILT_IN } from './adapter-names.js'
import { loadConfig } from './load.js'
import { nymbalConfigSchema, type NymbalConfigInput } from './schema.js'

// The `commerce.notifications` block: a config without one keeps parsing and gets the kernel's log line; the addresses
// that are told are checked at load, each named by its place in the list; and the kernel's own providers are `native`,
// which a preview takes, and `webhook`.

function config(notifications?: unknown): NymbalConfigInput {
  return {
    store: { name: 'Test', currency: 'GBP', locale: 'en-GB', timezone: 'Europe/London' },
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
      ...(notifications !== undefined && { notifications }),
    },
    http: { adapter: 'fastify', port: 3001 },
    deployment: { strategy: 'standard' },
  } as NymbalConfigInput
}

/** The parsed block, or the refused paths. */
function parsed(notifications?: unknown): { block: unknown } | { refusedAt: string[] } {
  const result = nymbalConfigSchema.safeParse(config(notifications))
  if (!result.success) return { refusedAt: result.error.issues.map((i) => i.path.join('.')) }
  return { block: (result.data.commerce as Record<string, unknown>)['notifications'] }
}

const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** What a merchant reads when the config is loaded from a project: the refusal's message, or null. */
async function refusal(notifications: unknown): Promise<string | null> {
  const dir = mkdtempSync(join(tmpdir(), 'notifications-config-'))
  dirs.push(dir)
  writeFileSync(
    join(dir, 'nymbal.config.ts'),
    `export default ${JSON.stringify(config(notifications), null, 2)}\n`,
  )
  return loadConfig(dir).then(
    () => null,
    (error: unknown) => (error as Error).message,
  )
}

const address = fc
  .tuple(fc.stringMatching(/^[a-z][a-z0-9]{0,8}$/), fc.stringMatching(/^[a-z][a-z0-9]{1,8}$/))
  .map(([name, shop]) => `${name}@${shop}.example`)
const notAnAddress = fc.constantFrom('nope', '', 'ops@', '@shop.example', 'ops shop.example')

describe('AC-1: the notifications block', () => {
  it('AC-1: with no commerce.notifications the config parses and the block is the native provider with no address', () => {
    expect(parsed()).toEqual({ block: { provider: 'native', email: [] } })
    expect(parsed({ provider: 'webhook', config: { url: 'https://ops.example/hook' } })).toEqual({
      block: { provider: 'webhook', config: { url: 'https://ops.example/hook' }, email: [] },
    })
  })

  it('AC-1: loading a project whose second address is no address is refused naming commerce.notifications.email[1]', async () => {
    const message = await refusal({ provider: 'native', email: ['ops@shop.example', 'nope'] })
    expect(message ?? 'it loaded').toContain('commerce.notifications.email[1]')
    expect(message).not.toContain('commerce.notifications.email[0]')
  })

  it('AC-1: any list of addresses is kept in order, and one entry that is no address is refused at its own place', () => {
    fc.assert(
      fc.property(
        fc.array(address, { maxLength: 4 }),
        notAnAddress,
        fc.nat({ max: 4 }),
        (addresses, bad, place) => {
          const at = Math.min(place, addresses.length)
          expect(parsed({ provider: 'native', email: addresses })).toEqual({
            block: { provider: 'native', email: addresses },
          })
          expect(parsed({ provider: 'native', email: addresses.toSpliced(at, 0, bad) })).toEqual({
            refusedAt: [`commerce.notifications.email.${at}`],
          })
        },
      ),
      { numRuns: 100 },
    )
  })

  it('AC-1: the catalogue holds native and webhook for the slot, both the kernel’s own, native first', () => {
    const catalogue = ADAPTER_CATALOGUE as unknown as Record<string, unknown>
    const builtIn = BUILT_IN as unknown as Record<string, readonly string[]>
    expect(catalogue['notifications']).toEqual({
      native: { builtIn: true },
      webhook: { builtIn: true },
    })
    expect(builtIn['notifications']).toEqual(['native', 'webhook'])
  })
})
