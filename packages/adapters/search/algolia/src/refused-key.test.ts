import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AdapterError, SearchAdapter } from '@nymbalhq/types'
import { isNotConfigured } from '../../../../platform/src/adapters/not-configured.js'
import { createAdapter } from './index.js'
import { adapterOn, algoliaConfig, capturingLogger, productDoc } from './tests/support.js'

// A key Algolia refuses, or one that is no key, leaves search off and says why, so the store starts and the merchant
// can correct it. Algolia here is a server that answers as the case says and keeps what it was asked.

afterEach(() => {
  vi.unstubAllGlobals()
})

interface Algolia {
  host: string
  /** `<method> <path>` of every request, in order. */
  requests: string[]
  /** How requests are answered from now on: refused with this status and message, or taken when null. */
  refusal: { status: number; message: string } | null
  close(): Promise<void>
}

async function algolia(refusal: Algolia['refusal']): Promise<Algolia> {
  const server = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      const path = req.url ?? ''
      self.requests.push(`${req.method} ${path}`)
      const refused = path === '/1/isalive' ? null : self.refusal
      res.writeHead(refused?.status ?? 200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(refused ?? { taskID: 1, status: 'published', hits: [], nbHits: 0 }))
    })
  })
  const self: Algolia = {
    host: '',
    requests: [],
    refusal,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  self.host = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return self
}

const OPERATIONS: Array<(adapter: SearchAdapter) => Promise<unknown>> = [
  (a) => a.index([productDoc('p-1', { name: 'Mug' })]),
  (a) => a.remove(['p-1']),
  (a) => a.replaceAll!([productDoc('p-1', { name: 'Mug' })]),
  (a) => a.search('mug'),
  (a) => a.facet('categoryIds'),
]

/** The error of each of the five operations, null for one that was not refused. */
async function refusals(adapter: SearchAdapter): Promise<Array<AdapterError | null>> {
  const errors: Array<AdapterError | null> = []
  for (const call of OPERATIONS) {
    errors.push(
      await call(adapter).then(
        () => null,
        (error: unknown) => error as AdapterError,
      ),
    )
  }
  return errors
}

const NOT_CONFIGURED = OPERATIONS.map(() => 'adapter.not_configured')

describe('AC-10: what Algolia answers at start decides whether search is off', () => {
  // Kills: a refused key that stops the store; a refused adapter that still says it indexes, so every product event is
  // retried until it dies, or that the relay asks after for ever as an outage; a reason that quotes the key.
  it.each([401, 403])(
    'AC-10: property: against %i initialize resolves with one warning, and from then on the adapter makes no request, serves nothing, refuses every operation as not configured, and is down for a reason that names the status, Algolia’s message and the replay but neither the key nor the ID',
    async (status) => {
      await fc.assert(
        fc.asyncProperty(
          fc.stringMatching(/^[a-f0-9]{32}$/),
          fc.stringMatching(/^[A-Z]{10}$/),
          async (apiKey, appId) => {
            // Some of what stands in front of an API quotes the credentials it refuses.
            const message = `Invalid Application-ID or API key: ${apiKey}`
            const server = await algolia({ status, message })
            try {
              const { logger, warnings } = capturingLogger()
              const config = algoliaConfig(server.host, { apiKey, appId })
              const adapter = await adapterOn(config, { logger })
              const asked = server.requests.length

              const health = await adapter.healthCheck()
              const errors = await refusals(adapter)

              expect(adapter.capabilities()).toEqual([])
              expect(isNotConfigured(adapter)).toBe(true)
              expect(errors.map((e) => e?.code)).toEqual(NOT_CONFIGURED)
              expect(server.requests.length).toBe(asked)
              expect(health.status).toBe('down')
              expect(health.detail).toContain(`${status}: Invalid Application-ID or API key`)
              expect(health.detail).toContain('nymbal replay --to search')
              expect(warnings.length).toBe(1)
              expect(warnings[0]).toContain('nymbal replay --to search')
              const said = [health.detail, ...warnings, ...errors.map(String)].join('\n')
              expect([apiKey, appId].filter((value) => said.includes(value))).toEqual([])
            } finally {
              await server.close()
            }
          },
        ),
        { numRuns: 5 },
      )
    },
    30_000,
  )

  // Kills: a request Algolia timed out read as a refusal, which turns search off until a restart.
  it('AC-10: against 408 initialize resolves with a warning as for an outage: the adapter still serves, and its next call writes the settings first', async () => {
    const server = await algolia({ status: 408, message: 'Request timeout' })
    try {
      const { logger, warnings } = capturingLogger()
      const config = algoliaConfig(server.host)
      const adapter = await adapterOn(config, { logger })
      const asked = server.requests.length
      server.refusal = null
      const indexed = await adapter.index([productDoc('p-1', { name: 'Mug' })])

      expect(warnings.length).toBe(1)
      expect(isNotConfigured(adapter)).toBe(false)
      expect([...adapter.capabilities()].sort()).toEqual(['facet', 'index', 'search'])
      expect(indexed).toEqual({ indexed: 1 })
      expect(server.requests.slice(asked).filter((r) => !r.startsWith('GET'))).toEqual([
        `PUT /1/indexes/${config.indexName}/settings`,
        `POST /1/indexes/${config.indexName}/batch`,
      ])
    } finally {
      await server.close()
    }
  }, 30_000)
})

describe('a key pasted into the application ID field', () => {
  // Kills: a start that Algolia does not answer printing the host, which is made of the ID, in its warning and in
  // every later call's error, or keeping as the cause a network error that names that host.
  it('property: when Algolia does not answer, neither the warning at start nor the error of any later call holds the ID, in its message, stack or cause', async () => {
    await fc.assert(
      fc.asyncProperty(fc.stringMatching(/^[a-f0-9]{32}$/), async (appId) => {
        vi.stubGlobal('fetch', async (input: string) => {
          const { host } = new URL(String(input))
          throw new TypeError('fetch failed', {
            cause: Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), {
              code: 'ENOTFOUND',
              hostname: host,
            }),
          })
        })
        const { logger, warnings } = capturingLogger()
        const config = { appId, apiKey: 'fake-admin-key', indexName: 'products' }

        const adapter = createAdapter({ slot: 'search', config, logger, env: {} })
        await adapter.initialize(config)
        const errors = await refusals(adapter)

        expect(warnings.length).toBe(1)
        expect(errors.map((e) => e?.code)).toEqual(
          OPERATIONS.map(() => 'adapter.algolia_unreachable'),
        )
        const said = [
          ...warnings,
          ...errors.flatMap((e) => {
            const { cause } = e as Error & { cause?: unknown }
            return [String(e), e?.stack ?? '', String(cause ?? ''), (cause as Error)?.stack ?? '']
          }),
        ].join('\n')
        expect(said.includes(appId)).toBe(false)
      }),
      { numRuns: 5 },
    )
  })
})

describe('AC-12: a key that cannot be sent', () => {
  // Kills: a key pasted with its line ending stopping the store.
  it('AC-12: property: a key holding a line break, a NUL or a character no header carries gives a slot that is down naming search.apiKey, not the value, and sends nothing', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.stringMatching(/^[a-f][a-f0-9]{11,31}$/),
        fc.constantFrom('\n', '\r\n', '\r', '\0', '\u2028', '\u20ac'),
        fc.stringMatching(/^([A-Z]{8,12})?$/),
        async (head, bad, tail) => {
          const sent: string[] = []
          vi.stubGlobal('fetch', async (input: string) => {
            sent.push(String(input))
            return new Response('{}')
          })
          const { logger, warnings } = capturingLogger()
          const config = { appId: 'FAKEAPP', apiKey: `${head}${bad}${tail}` }

          const adapter = createAdapter({ slot: 'search', config, logger, env: {} })
          await adapter.initialize(config)
          const health = await adapter.healthCheck()
          const errors = await refusals(adapter)

          expect(sent).toEqual([])
          expect(health.status).toBe('down')
          expect(health.detail).toContain('search.apiKey')
          expect(errors.map((e) => e?.code)).toEqual(NOT_CONFIGURED)
          expect(adapter.capabilities()).toEqual([])
          expect(isNotConfigured(adapter)).toBe(true)
          const said = [health.detail, ...warnings, ...errors.map(String)].join('\n')
          expect([head, tail].filter((part) => part !== '' && said.includes(part))).toEqual([])
        },
      ),
      { numRuns: 50 },
    )
  })
})
