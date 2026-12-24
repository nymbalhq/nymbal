import { randomUUID } from 'node:crypto'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { rollbackImport, runWooCommerceImport } from '@nymbalhq/importers'
import { importCopyProposal } from '@nymbalhq/platform'
import type { ProductSnapshot } from '@nymbalhq/types'
import { copyStandIn, groundedCopy, withSomethingToWriteFrom } from './support/ai-copy.js'
import {
  ADMIN,
  copyModel,
  copyOfRun,
  IMPORTER,
  proposalsOf,
  serveStore,
  withAi,
  type CopyRow,
} from './support/import-copy.js'
import {
  importedProducts,
  loadRecordedStore,
  localMedia,
  recordedFetch,
  recordedImportOptions,
  type ImportEnv,
} from './support/recorded-store.js'
import { openStoreApp, seedStore, type StoreApp } from './support/store-app.js'
import {
  CHANGED_AT,
  runOver,
  SINCE,
  simpleProduct,
  sinceForAll,
  stateOf,
} from './support/woo-delta.js'
import type { Rec, WooStore } from './support/woo-store.js'

// Copy a model writes during an import, against whole stores built from the platform's dist through createApp on a
// SQLite file: the shop shows what was imported until a person decides, each product is written about once however
// often the import runs, a delta keeps only approved copy, and a rollback takes the waiting copy with the product.
// The model is a script; no provider is called. Needs `pnpm build`.

afterEach(() => {
  vi.unstubAllGlobals()
})

const PRODUCTS: Array<'categories' | 'products'> = ['categories', 'products']
const FIELDS = ['description', 'shortDescription', 'seoTitle', 'seoDescription'] as const

const sourceOf = (products: Rec[]): WooStore => ({
  categories: [],
  products,
  variations: {},
  customers: [],
  orders: [],
  reviews: [],
})

const numbered = (n: number) => Array.from({ length: n }, (_, i) => simpleProduct(i + 1))
const nameOf = (wcId: number) => `product ${wcId}`

async function productOf(env: StoreApp, wcId: number): Promise<ProductSnapshot> {
  return env.app.services.product.getById((await stateOf(env)).wcToNymbalProduct[wcId]!)
}

const textsOf = (p: ProductSnapshot) => Object.fromEntries(FIELDS.map((f) => [f, p[f]]))

const lastSeq = (env: StoreApp): number =>
  env.rows<{ s: number | null }>('SELECT max(seq) AS s FROM events')[0]!.s ?? 0

/** The product ids of every `product.updated.v1` published after `seq`. */
const updatedSince = (env: StoreApp, seq: number): string[] =>
  env
    .rows<{
      id: string
    }>(
      `SELECT json_extract(envelope, '$.payload.product.id') AS id FROM events WHERE type = 'product.updated.v1' AND seq > ?`,
      seq,
    )
    .map((r) => r.id)

/** An answer with what differs between two stores left out: ids, times and what is keyed by them. */
function comparable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(comparable)
  if (typeof value !== 'object' || value === null) return value
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([key]) => !(/^id$|Ids?$|At$/.test(key) || key === 'nextCursor'))
      .map(([key, inner]) => [key, comparable(inner)]),
  )
}

describe('AC-3: the shop shows the imported text until copy is approved', () => {
  /** Recorded store A imported whole, and what the store then holds, its product API serves and its search finds. */
  async function importStoreA(ai: boolean) {
    const store = loadRecordedStore('store-a-gbp')
    const env = await openStoreApp()
    try {
      const model = copyStandIn((name) => JSON.stringify(groundedCopy(name)))
      vi.stubGlobal('fetch', recordedFetch(store).fetch)
      const opts = recordedImportOptions(store, env.dir, { ai })
      await runWooCommerceImport(opts, {
        ...withAi(env, ai ? model.ai : null),
        media: localMedia(env.dir),
      })
      vi.unstubAllGlobals()
      await env.app.relay.drain()
      const products = await importedProducts(
        { services: env.app.services } as unknown as ImportEnv,
        opts.statePath,
      )
      const served = await serveStore(env)
      try {
        const answers: Record<string, unknown> = {
          list: comparable(await served.get('/api/products?limit=100')),
        }
        for (const [wcId, p] of products) {
          if (p.status !== 'active') continue
          answers[`product ${wcId}`] = comparable(await served.get(`/api/products/${p.slug}`))
        }
        // A word only the model's copy holds, and one of the shop's own.
        for (const q of ['everyday', 'shirt']) {
          answers[`search ${q}`] = comparable(await served.get(`/api/products/search?q=${q}`))
        }
        return {
          stored: Object.fromEntries([...products].map(([id, p]) => [id, comparable(p)])),
          answers,
          rows: proposalsOf(env),
          wcIdOf: new Map([...products].map(([wcId, p]) => [p.id, wcId])),
          eligible: withSomethingToWriteFrom(store).filter((id) => products.has(id)),
        }
      } finally {
        await served.stop()
      }
    } finally {
      await env.close()
    }
  }

  it('AC-3: recorded store A imported with AI leaves every product, and what the product API and search answer, equal to an import without AI, with one pending import row per product written about and none without AI', async () => {
    const without = await importStoreA(false)
    const withCopy = await importStoreA(true)

    expect(withCopy.stored).toEqual(without.stored)
    expect(withCopy.answers).toEqual(without.answers)
    expect(without.rows).toEqual([])
    expect(withCopy.eligible.length).toBeGreaterThan(1)
    expect(
      withCopy.rows
        .map((r) => [withCopy.wcIdOf.get(r.productId), r.proposer, r.status])
        .sort((a, b) => Number(a[0]) - Number(b[0])),
    ).toEqual(
      [...withCopy.eligible].sort((a, b) => a - b).map((wcId) => [wcId, IMPORTER, 'pending']),
    )
  }, 120_000)
})

describe('AC-4: each product is written about once', () => {
  type Fate = 'waiting' | 'approved' | 'rejected'
  const N = 5

  it('AC-4: property: an import stopped after any k answers, its rows then left waiting, approved or rejected at random, and run again (plainly or fresh): over both runs the model answered once per product whose copy passed, there is one row per product, each as it was decided, and an approved product keeps the copy approved', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: N }),
        fc.subarray(numbered(N).map((p) => p['name'] as string)),
        fc.array(fc.constantFrom<Fate>('waiting', 'approved', 'rejected'), {
          minLength: N,
          maxLength: N,
        }),
        fc.boolean(),
        async (k, refused, fates, fresh) => {
          const env = await openStoreApp()
          let served: Awaited<ReturnType<typeof serveStore>> | undefined
          try {
            const store = sourceOf(numbered(N))
            const model = copyModel({ refused: new Set(refused) })
            const { stopped } = model.startRun(1, k)
            const first = runOver(
              env,
              { store, entities: PRODUCTS, ai: true },
              withAi(env, model.ai),
            )
            first.catch(() => undefined)
            await Promise.race([stopped, first])

            served = await serveStore(env)
            const decided = new Map<string, CopyRow['status']>()
            for (const [i, row] of proposalsOf(env, IMPORTER).entries()) {
              const { proposals } = env.app.services
              const view =
                fates[i] === 'approved'
                  ? await proposals.approve(row.id, ADMIN)
                  : fates[i] === 'rejected'
                    ? await proposals.reject(row.id, ADMIN)
                    : await proposals.get(row.id)
              decided.set(row.id, view!.status)
            }

            model.startRun(2)
            await runOver(
              env,
              { store, entities: PRODUCTS, ai: true, fresh },
              withAi(env, model.ai),
            )

            const label = JSON.stringify({ k, refused, fates, fresh })
            const names = numbered(N).map((p) => p['name'] as string)
            const times = (of: (name: string) => number) => names.map((n) => [n, of(n)])
            const products = env.rows<{ id: string; name: string; description: string }>(
              'SELECT id, name, description FROM products',
            )
            const rows = proposalsOf(env, IMPORTER)
            const nameById = new Map(products.map((p) => [p.id, p.name]))
            expect(
              times((n) => model.answered.filter((a) => a.name === n && a.passed).length),
              label,
            ).toEqual(times(() => 1))
            expect(
              times((n) => rows.filter((r) => nameById.get(r.productId) === n).length),
              label,
            ).toEqual(times(() => 1))
            for (const row of rows) {
              const before = decided.get(row.id)
              expect(row.status, label).toBe(before ?? 'pending')
              const product = products.find((p) => p.id === row.productId)!
              // Approved copy is the first run's; every other product still has the text it was imported with.
              expect(product.description, label).toBe(
                before === 'applied'
                  ? copyOfRun(product.name, 1).description
                  : `about ${product.name}`,
              )
            }
          } finally {
            await served?.stop()
            await env.close()
          }
        },
      ),
      {
        numRuns: 12,
        examples: [
          [3, [], ['approved', 'rejected', 'waiting', 'waiting', 'waiting'], false],
          [N, ['product 2'], ['approved', 'rejected', 'waiting', 'approved', 'rejected'], true],
        ],
      },
    )
  }, 300_000)
})

describe('AC-5: a delta keeps approved copy and no other', () => {
  it('AC-5: of four products re-listed with new names and texts, the one whose copy was approved and the one an earlier version marked enriched keep their four fields and take the name, while those whose copy waits or was rejected hold what a first import of the new source writes; a product whose copy was approved, re-listed with its source unchanged, is not written', async () => {
    const [approved, waiting, rejected, marked, untouched] = [1, 2, 3, 4, 5] as const
    const all = [approved, waiting, rejected, marked]
    const changed = sourceOf([
      ...all.map((id) =>
        simpleProduct(id, {
          name: `renamed product ${id}`,
          description: `new words about product ${id}`,
          short_description: `new short words about product ${id}`,
          date_modified_gmt: CHANGED_AT,
        }),
      ),
      // Listed as modified, with the name and text it was first imported with.
      simpleProduct(untouched, { date_modified_gmt: CHANGED_AT }),
    ])
    const first = await openStoreApp()
    const imported = new Map<number, ProductSnapshot>()
    try {
      await runOver(first, { store: changed, entities: PRODUCTS })
      for (const id of all) imported.set(id, await productOf(first, id))
    } finally {
      await first.close()
    }

    const env = await openStoreApp()
    const served = await serveStore(env)
    try {
      const model = copyModel({ refused: new Set([nameOf(marked)]) })
      await runOver(
        env,
        { store: sourceOf(numbered(5)), entities: PRODUCTS, ai: true },
        withAi(env, model.ai),
      )
      const { proposals, product } = env.app.services
      const rowFor = new Map(proposalsOf(env, IMPORTER).map((r) => [r.productId, r.id]))
      const rowOf = async (wcId: number) => rowFor.get((await productOf(env, wcId)).id)!
      const written = [approved, waiting, rejected, untouched]
      expect([...rowFor.keys()].sort()).toEqual(
        (await Promise.all(written.map(async (id) => (await productOf(env, id)).id))).sort(),
      )
      await proposals.approve(await rowOf(approved), ADMIN)
      await proposals.approve(await rowOf(untouched), ADMIN)
      await proposals.reject(await rowOf(rejected), ADMIN)
      // As an earlier version left it: the copy on the product, the marker beside it and no row of the import's.
      const legacy = await productOf(env, marked)
      await product.update(legacy.id, {
        ...copyOfRun(nameOf(marked), 1),
        metadata: {
          ...legacy.metadata,
          woocommerce: {
            ...(legacy.metadata['woocommerce'] as Record<string, unknown>),
            enriched: true,
          },
        },
      })
      const answeredAtImport = model.answered.length
      const untouchedBefore = await productOf(env, untouched)
      const seqBefore = lastSeq(env)

      await runOver(
        env,
        { store: changed, entities: PRODUCTS, ai: true, since: sinceForAll(SINCE) },
        withAi(env, model.ai),
      )

      const after = await Promise.all(
        all.map(async (id) => {
          const p = await productOf(env, id)
          return [id, p.name, textsOf(p)]
        }),
      )
      const expected = (id: number) =>
        id === approved || id === marked ? copyOfRun(nameOf(id), 1) : textsOf(imported.get(id)!)
      expect(after).toEqual(all.map((id) => [id, imported.get(id)!.name, expected(id)]))
      expect(model.answered.length).toBe(answeredAtImport)
      expect(textsOf(untouchedBefore)).toEqual(copyOfRun(nameOf(untouched), 1))
      expect(await productOf(env, untouched)).toEqual(untouchedBefore)
      const updated = updatedSince(env, seqBefore)
      expect(updated).toContain((await productOf(env, approved)).id)
      expect(updated).not.toContain(untouchedBefore.id)
    } finally {
      await served.stop()
      await env.close()
    }
  }, 120_000)
})

describe('AC-6: a rollback takes the waiting copy with its product', () => {
  const N = 5

  it('AC-6: property: stopped after any k products removed and run again, or run whole, the import row waiting for each imported product is rejected by import.rollback, and every other row is as it was: those decided, an agent’s on an imported product, and the import’s on a product of the store’s own', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.boolean(), { minLength: N, maxLength: N }),
        fc.integer({ min: 0, max: N }),
        async (rejected, k) => {
          const env = await openStoreApp()
          try {
            const { proposals, product } = env.app.services
            const seeded = await seedStore(env)
            const model = copyModel()
            await runOver(
              env,
              { store: sourceOf(numbered(N)), entities: PRODUCTS, ai: true },
              withAi(env, model.ai),
            )
            const own = await product.getById(seeded.productId)
            await proposals.propose(importCopyProposal(own, groundedCopy(own.name), randomUUID()))
            const imported = await productOf(env, 1)
            await proposals.propose({
              ...importCopyProposal(imported, groundedCopy(imported.name), randomUUID()),
              caller: { auth: { userId: 'admin-agent' }, agent: { name: 'nymbal-import' } },
            })
            const importedIds = new Set((await stateOf(env)).importedIds.products)
            for (const [i, row] of proposalsOf(env, IMPORTER)
              .filter((r) => importedIds.has(r.productId))
              .entries()) {
              if (rejected[i]) await proposals.reject(row.id, ADMIN, 'not this copy')
            }
            const before = proposalsOf(env)

            // Holds the (k+1)-th product removal for good, as a rollback stopped there; k = N never stops.
            let removals = 0
            let reached!: () => void
            const stopped = new Promise<void>((resolve) => (reached = resolve))
            const services = {
              ...env.app.services,
              product: {
                ...product,
                delete: (id: string) => {
                  removals += 1
                  if (removals <= k) return product.delete(id)
                  reached()
                  return new Promise<void>(() => undefined)
                },
              },
            }
            const { repos } = env.app
            const first = rollbackImport({ statePath: env.statePath }, { services, repos })
            first.catch(() => undefined)
            await Promise.race([stopped, first])
            if (k < N) {
              await rollbackImport(
                { statePath: env.statePath },
                { services: env.app.services, repos },
              )
            }

            expect(proposalsOf(env), JSON.stringify({ rejected, k })).toEqual(
              before.map((row) =>
                row.proposer === IMPORTER &&
                row.status === 'pending' &&
                importedIds.has(row.productId)
                  ? {
                      ...row,
                      status: 'rejected',
                      decidedBy: 'import.rollback',
                      reason: 'the import was rolled back',
                    }
                  : row,
              ),
            )
            expect(before.filter((r) => r.proposer === IMPORTER).length).toBe(N + 1)
          } finally {
            await env.close()
          }
        },
      ),
      { numRuns: 12, examples: [[[false, false, true, false, false], N]] },
    )
  }, 300_000)
})

describe('AC-8: the report counts the import copy waiting', () => {
  it('AC-8: copyWaiting is the number of import rows waiting after a first import, a re-run that proposes nothing, a delta that created one product, and an import with AI off, and falls by the ones decided in between', async () => {
    const env = await openStoreApp()
    try {
      const { proposals } = env.app.services
      const model = copyModel()
      const deps = withAi(env, model.ai)
      const a = sourceOf(numbered(4))
      const withNew = sourceOf([...a.products, simpleProduct(5, { date_modified_gmt: CHANGED_AT })])
      const counts: Array<[proposed: number, copyWaiting: number, rowsWaiting: number]> = []
      const run = async (over: Parameters<typeof runOver>[1], using = deps) => {
        const report = (await runOver(env, over, using)).report!
        const rows = proposalsOf(env, IMPORTER).filter((r) => r.status === 'pending')
        counts.push([report.enriched.proposed, report.copyWaiting, rows.length])
      }

      await run({ store: a, entities: PRODUCTS, ai: true })
      await run({ store: a, entities: PRODUCTS, ai: true })
      await run({ store: withNew, entities: PRODUCTS, ai: true, since: sinceForAll(SINCE) })
      await run({ store: withNew, entities: PRODUCTS, ai: false })
      expect(counts).toEqual([
        [4, 4, 4],
        [0, 4, 4],
        [1, 5, 5],
        [0, 5, 5],
      ])

      await proposals.reject(proposalsOf(env, IMPORTER)[0]!.id, ADMIN)
      await run({ store: withNew, entities: PRODUCTS, ai: false }, withAi(env, null))
      expect(counts.at(-1)).toEqual([0, 4, 4])
    } finally {
      await env.close()
    }
  }, 120_000)
})
