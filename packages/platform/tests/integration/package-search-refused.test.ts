import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { EVT_PRODUCT_CREATED, type SettingsListing } from '@nymbalhq/types'
import { cliEnv, doctorJson, migratedSqlite, runCli } from '../../../../tests/support/doctor.js'
import { project } from '../../../../tests/support/project.js'
import {
  startFakeAlgolia,
  type FakeAlgolia,
} from '../../../adapters/search/algolia/src/tests/fake-algolia.js'
import { runSeed } from '../../src/seed/run.js'
import { adminSession } from '../support/audit-http.js'
import { serveKernel, type ServedKernel } from '../support/http.js'
import { createKernel, kernelConfig } from '../support/kernel.js'
import {
  ALGOLIA_PACKAGE_DIR,
  eventRows,
  inProject,
  lastSeq,
  withSearch,
} from '../support/package-search.js'

// A store whose Algolia (the fake) refuses its key, or that has none: it starts with search off, sells, and says why
// search is off where a merchant looks (the admin's Settings) and where whoever runs it does (`nymbal doctor`, the
// built CLI). Kernels run from `src/` in a store project whose @nymbalhq/search-algolia is the workspace package's
// build, so `pnpm build` comes first.

const RIGHT_KEY = 'algolia-admin-key'
const WRONG_KEY = 'algolia-mistyped-key'

let store = ''
let parent = ''
let fake: FakeAlgolia
let served: ServedKernel | undefined
const savedKey = process.env['ALGOLIA_API_KEY']

beforeAll(async () => {
  delete process.env['ALGOLIA_API_KEY']
  parent = mkdtempSync(join(tmpdir(), 'package-search-refused-'))
  store = project({ '@nymbalhq/search-algolia': ALGOLIA_PACKAGE_DIR }, { parent, prefix: 'store-' })
  fake = await startFakeAlgolia({ apiKey: RIGHT_KEY })
}, 60_000)

afterEach(async () => {
  await served?.stop()
  served = undefined
})

afterAll(async () => {
  if (savedKey !== undefined) process.env['ALGOLIA_API_KEY'] = savedKey
  await fake?.close()
  rmSync(parent, { recursive: true, force: true })
})

const searchOn = (config: { apiKey?: string; host?: string }) =>
  withSearch({
    provider: 'algolia',
    config: {
      appId: 'FAKEAPP',
      host: fake.host,
      indexName: `refused-${randomUUID().slice(0, 8)}`,
      ...config,
    },
  })

/** The store with its search configured so, served. */
async function open(config: { apiKey?: string }): Promise<ServedKernel> {
  const kernel = await inProject(store, () =>
    createKernel({ dialect: 'sqlite', configure: searchOn(config) }),
  )
  served = await serveKernel(kernel)
  return served
}

/** Each slot Settings lists, with what the page is told is wrong with it. */
async function problems(at: ServedKernel): Promise<Array<[string, string | undefined]>> {
  const admin = await adminSession(at.kernel, at.baseUrl)
  const { status, body } = await admin.send<SettingsListing>('GET', '/api/admin/settings')
  expect(status, JSON.stringify(body)).toBe(200)
  return body.data!.slots.map((slot) => [slot.slot, slot.problem])
}

async function read<T>(at: ServedKernel, path: string): Promise<T> {
  const res = await fetch(`${at.baseUrl}${path}`, { headers: { accept: 'application/json' } })
  expect(res.status, path).toBe(200)
  return ((await res.json()) as { data: T }).data
}

/** What `nymbal doctor --json` says of the search slot of a store configured so. */
async function doctorOnSearch(config: { apiKey?: string }) {
  const dir = project(
    { '@nymbalhq/search-algolia': ALGOLIA_PACKAGE_DIR },
    { parent, prefix: 'doctor-' },
  )
  const sqlitePath = join(dir, 'store.sqlite')
  await migratedSqlite(sqlitePath)
  writeFileSync(
    join(dir, 'nymbal.config.ts'),
    `export default ${JSON.stringify(searchOn(config)(kernelConfig('sqlite')), null, 2)}\n`,
  )
  const run = await runCli(['doctor', '--json'], {
    cwd: dir,
    env: cliEnv({ NYMBAL_SQLITE_PATH: sqlitePath, ALGOLIA_API_KEY: undefined }),
  })
  return { run, search: doctorJson(run.stdout).checks.find((c) => c.name === 'slot search') }
}

describe('AC-11: a store whose Algolia refuses the key', () => {
  // Kills: a mistyped key that stops the store; one that starts it with every product event retried until it dies; one
  // that starts it with nothing saying why search is gone.
  it('AC-11: it starts, the shop is told of no search, a product created is listed and its event delivered once, and Settings and nymbal doctor give the same reason, without the key', async () => {
    const at = await open({ apiKey: WRONG_KEY })
    const { search } = await read<{ search: { capabilities: string[] } }>(at, '/api/capabilities')
    expect(search.capabilities).toEqual([])

    const admin = await adminSession(at.kernel, at.baseUrl)
    const from = lastSeq(at.kernel.target)
    const slug = `refused-${randomUUID().slice(0, 8)}`
    const created = await admin.send<{ id: string }>('POST', '/api/admin/products', {
      slug,
      name: 'Listed while search is off',
      description: '',
      status: 'active',
      variants: [{ sku: slug, name: 'Default', priceMinor: 1200, stock: 1, options: [] }],
    })
    expect(created.status, JSON.stringify(created.body)).toBe(201)
    await at.kernel.app.relay.drain()
    const listed = async () =>
      (await read<{ items: Array<{ slug: string }> }>(at, '/api/products?limit=100')).items.map(
        (p) => p.slug,
      )
    await expect.poll(listed, { timeout: 10_000 }).toContain(slug)
    const events = eventRows(at.kernel.target, from)
    expect(events.filter((e) => e.type === EVT_PRODUCT_CREATED).length).toBe(1)
    expect(
      events.filter((e) => e.attempts > 0 || e.dead_at !== null || e.delivered_at === null),
    ).toEqual([])

    const told = await problems(at)
    const doctor = await doctorOnSearch({ apiKey: WRONG_KEY })
    const problem = told.find(([slot]) => slot === 'search')?.[1]
    expect(problem).toMatch(/refused the application ID or the API key \(403: .*replay --to search/)
    expect(doctor.search?.status, doctor.run.out).toBe('down')
    expect(doctor.search?.detail).toBe(`algolia: ${problem}`)
    expect(JSON.stringify(told) + doctor.run.out).not.toContain(WRONG_KEY)
  }, 90_000)

  // Kills: a reason only Algolia's refusal gives, or one shown on a slot that works.
  it('AC-11: Settings names the missing field when the key is set nowhere, and no problem once the key is right', async () => {
    const [without] = await problems(await open({}))
    await served!.stop()
    const [right] = await problems(await open({ apiKey: RIGHT_KEY }))

    expect([without?.[0], right?.[0]]).toEqual(['search', 'search'])
    expect(without?.[1]).toMatch(/algolia is not configured: search\.apiKey not set/)
    expect(right?.[1]).toBeUndefined()
  }, 90_000)

  // Kills: the demo seed's rebuild sent to an adapter that refuses it, so a new project with a mistyped key, or none,
  // dies on its first `nymbal dev`.
  it.each([
    ['refused', WRONG_KEY],
    ['set nowhere', undefined],
  ])(
    'AC-11: the demo seed fills a new store whose key is %s, and the shop lists its products',
    async (_how, apiKey) => {
      const at = await open(apiKey === undefined ? {} : { apiKey })
      const { config, store: commandStore, documentStore, eventBus, logger, app } = at.kernel
      const seeded = await runSeed({
        config,
        commandStore,
        documentStore,
        eventBus,
        logger,
        version: '0.0.0',
        search: app.adapters.search,
      })
      const listed = await read<{ items: unknown[] }>(at, '/api/products?limit=100')
      expect(seeded.products).toBeGreaterThan(0)
      expect(listed.items.length).toBe(seeded.products)
    },
    90_000,
  )

  // Kills: every 4xx let through, so Nymbal's own settings refused by Algolia ship as search silently off.
  it('AC-11: an Algolia that answers 400 is not about the key: the store does not start, and the error names the status', async () => {
    const refusing = createServer((_req, res) => {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ message: 'invalid setting', status: 400 }))
    })
    await new Promise<void>((resolve) => refusing.listen(0, '127.0.0.1', () => resolve()))
    const host = `http://127.0.0.1:${(refusing.address() as AddressInfo).port}`
    try {
      await expect(
        inProject(store, () =>
          createKernel({
            dialect: 'sqlite',
            configure: searchOn({ apiKey: RIGHT_KEY, host }),
          }),
        ),
      ).rejects.toThrow(/400: invalid setting/)
    } finally {
      await new Promise<void>((resolve) => refusing.close(() => resolve()))
    }
  }, 60_000)
})
