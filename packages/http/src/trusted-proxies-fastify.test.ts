import Fastify from 'fastify'
import fc from 'fast-check'
import { afterEach, describe, expect, it } from 'vitest'
import { nymbalConfigSchema, resolveTrustedProxies, securitySchema } from '@nymbalhq/config'
import { ConfigError, type Logger } from '@nymbalhq/types'
import { FastifyHttpAdapter } from './fastify-adapter.js'

// proxy-addr compiles the trusted list when Fastify is constructed and throws a bare TypeError for an entry it
// refuses (a /0 prefix among them). Whatever the resolver lets through must build a server: the store learns of a bad
// entry as a ConfigError naming it, never as an uncaught TypeError at boot.

const LIST_VAR = 'NYMBAL_TRUSTED_PROXIES'

const config = nymbalConfigSchema.parse({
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
  },
  http: { adapter: 'fastify' },
  deployment: { strategy: 'standard' },
})

const hextet = fc.integer({ min: 0, max: 0xffff }).map((n) => n.toString(16))
const ipv6 = fc.array(hextet, { minLength: 8, maxLength: 8 }).map((h) => h.join(':'))
const entry = fc.oneof(
  fc.constantFrom('loopback', 'linklocal', 'uniquelocal', 'loopbak', 'localhost', ''),
  fc.constantFrom('0.0.0.0/0', '::/0'),
  fc.ipV4(),
  ipv6,
  fc.tuple(fc.ipV4(), fc.integer({ min: 0, max: 40 })).map(([a, p]) => `${a}/${p}`),
  fc.tuple(ipv6, fc.integer({ min: 0, max: 140 })).map(([a, p]) => `${a}/${p}`),
)

describe('AC-3: every list the resolver accepts builds a Fastify instance', () => {
  it('AC-3: property: over generated lists, valid and not, the resolver either throws a ConfigError or returns a list Fastify({ trustProxy: list }) is constructed with, and it refuses the lists Fastify would throw on', () => {
    let accepted = 0
    let refused = 0
    fc.assert(
      fc.property(fc.array(entry, { minLength: 1, maxLength: 4 }), (list) => {
        let resolved: string[] | ConfigError
        try {
          resolved = resolveTrustedProxies(config, { [LIST_VAR]: list.join(',') }).trustedProxies
        } catch (error) {
          if (!(error instanceof ConfigError)) throw error
          resolved = error
        }
        let built: 'built' | string
        try {
          Fastify({ trustProxy: Array.isArray(resolved) ? resolved : list })
          built = 'built'
        } catch (error) {
          built = (error as Error).message
        }
        const verdict = Array.isArray(resolved)
          ? `accepted, Fastify ${built}`
          : /^config\.trusted_proxies_(invalid|everyone)$/.test(resolved.code)
            ? 'refused'
            : `refused as ${resolved.code}`
        if (Array.isArray(resolved)) accepted += 1
        else refused += 1
        expect(['accepted, Fastify built', 'refused']).toContain(verdict)
      }),
      { numRuns: 400 },
    )
    // Both halves ran: the generator reaches lists of each kind.
    expect(Math.min(accepted, refused)).toBeGreaterThanOrEqual(20)
  })
})

// A peer whose address is IPv4-compatible IPv6 (::a.b.c.d, the deprecated ::/96) is another machine, never the IPv4
// host a.b.c.d. Whatever the list, it is its own client address and its X-Forwarded-For is ignored; in a chain from a
// listed peer such an entry is a client, where the walk stops. Requests are injected with the socket peer they name.

interface Warned {
  fields: Record<string, unknown>
  message: string
}

function recordingLogger(): { logger: Logger; warned: Warned[] } {
  const warned: Warned[] = []
  const quiet = () => {}
  const logger = {
    trace: quiet,
    debug: quiet,
    info: quiet,
    warn: (fields: Record<string, unknown>, message: string) => {
      warned.push({ fields, message })
    },
    error: quiet,
    fatal: quiet,
    child: () => logger,
  } as unknown as Logger
  return { logger, warned }
}

const adapters: FastifyHttpAdapter[] = []
afterEach(async () => {
  for (const adapter of adapters.splice(0)) await adapter.stop().catch(() => {})
})

/** An adapter on `trustedProxies` (absent: the default) with a route answering the request's client address. */
function served(trustedProxies?: string[], logger: Logger = recordingLogger().logger) {
  const adapter = new FastifyHttpAdapter({
    logger,
    security: securitySchema.parse({ adapter: 'middleware', csrf: false }),
    ...(trustedProxies !== undefined && { trustedProxies }),
  })
  adapter.registerRoute('GET', '/api/ip', async (ctx) => ({ status: 200, body: { ip: ctx.ip } }))
  adapters.push(adapter)
  return async (peer: string, forwardedFor?: string): Promise<string> => {
    const res = await adapter.inject({
      method: 'GET',
      url: '/api/ip',
      remoteAddress: peer,
      headers: forwardedFor === undefined ? {} : { 'x-forwarded-for': forwardedFor },
    })
    if (res.statusCode !== 200)
      throw new Error(`GET /api/ip from ${peer} answered ${res.statusCode}`)
    return (JSON.parse(res.body) as { ip: string }).ip
  }
}

const octet = fc.integer({ min: 0, max: 255 })
const quad = (a: number, b: fc.Arbitrary<number> = octet) =>
  fc.tuple(b, octet, octet).map(([x, y, z]) => `${a}.${x}.${y}.${z}`)
/** A list entry: a preset, an IPv4 address or an IPv4 CIDR. */
const listEntry = fc.oneof(
  fc.constantFrom('loopback', 'linklocal', 'uniquelocal'),
  fc.ipV4(),
  fc.tuple(fc.ipV4(), fc.integer({ min: 1, max: 32 })).map(([a, p]) => `${a}/${p}`),
)
/** An IPv4 address the list's entry holds, so ::a.b.c.d is the peer proxy-addr would misread as listed. */
const heldBy = (list: readonly string[]): fc.Arbitrary<string> =>
  fc.constantFrom(...list).chain((entry): fc.Arbitrary<string> => {
    switch (entry) {
      case 'loopback':
        return quad(127)
      case 'uniquelocal':
        return fc.oneof(
          quad(10),
          quad(172, fc.integer({ min: 16, max: 31 })),
          quad(192, fc.constant(168)),
        )
      case 'linklocal':
        return quad(169, fc.constant(254))
      default:
        return fc.constant(entry.split('/')[0]!)
    }
  })
/** a.b.c.d with ::a.b.c.d in ::/96 but neither :: nor ::1. */
const compatibleV4 = (v4: string) => v4 !== '0.0.0.0' && v4 !== '0.0.0.1'

describe('an IPv4-compatible peer (::a.b.c.d) is never a listed proxy', () => {
  it('AC-2: property: for any list of presets, IPv4 addresses and IPv4 CIDRs, a peer ::a.b.c.d sending any X-Forwarded-For chain of 1 to 5 addresses resolves to itself, and a peer ::ffff:a.b.c.d resolves as the peer a.b.c.d does', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc
          .array(listEntry, { minLength: 1, maxLength: 4 })
          .chain((list) =>
            fc.tuple(fc.constant(list), fc.oneof(heldBy(list), fc.ipV4()).filter(compatibleV4)),
          ),
        fc.array(fc.oneof(fc.ipV4(), fc.ipV6()), { minLength: 1, maxLength: 5 }),
        async ([list, v4], chain) => {
          fc.pre(!chain.includes(v4))
          const ipOf = served(list)
          const forwarded = chain.join(', ')
          const compatible = `::${v4}`
          const mapped = `::ffff:${v4}`
          // An address the request resolved to, with the peer's own text read as "the peer".
          const asResolved = (ip: string, peer: string) => (ip === peer ? 'the peer' : ip)

          expect(await ipOf(compatible, forwarded)).toBe(compatible)
          expect(asResolved(await ipOf(mapped, forwarded), mapped)).toBe(
            asResolved(await ipOf(v4, forwarded), v4),
          )
        },
      ),
      { numRuns: 100 },
    )
  })

  it('AC-4: under loopback and uniquelocal, X-Forwarded-For 203.0.113.9, ::10.0.0.1 from 127.0.0.1 resolves ::10.0.0.1, where the walk stops, while 203.0.113.9, 10.0.0.1 walks past the private hop to 203.0.113.9', async () => {
    const ipOf = served(['loopback', 'uniquelocal'])

    const compatibleHop = await ipOf('127.0.0.1', '203.0.113.9, ::10.0.0.1')
    const privateHop = await ipOf('127.0.0.1', '203.0.113.9, 10.0.0.1')

    expect([compatibleHop, privateHop]).toEqual(['::10.0.0.1', '203.0.113.9'])
  })

  it('AC-5: under the default list, the warning for X-Forwarded-For from peer ::10.1.2.3 names the peer and suggests no NYMBAL_TRUSTED_PROXIES value, while the one for peer 10.1.2.3 suggests uniquelocal', async () => {
    const compatible = recordingLogger()
    const plain = recordingLogger()

    const ips = [
      await served(undefined, compatible.logger)('::10.1.2.3', '203.0.113.9'),
      await served(undefined, plain.logger)('10.1.2.3', '203.0.113.9'),
    ]

    expect(ips).toEqual(['::10.1.2.3', '10.1.2.3'])
    expect(compatible.warned).toHaveLength(1)
    expect(compatible.warned[0]!.fields).toMatchObject({ peer: '::10.1.2.3', suggested: null })
    expect(compatible.warned[0]!.message).toContain('::10.1.2.3')
    expect(compatible.warned[0]!.message).not.toMatch(/NYMBAL_TRUSTED_PROXIES=/)
    expect(plain.warned.map((w) => w.fields.suggested)).toEqual(['uniquelocal'])
    expect(plain.warned[0]!.message).toContain('NYMBAL_TRUSTED_PROXIES=uniquelocal')
  })
})
