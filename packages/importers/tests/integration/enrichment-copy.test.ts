import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AiAdapter } from '@nymbalhq/types'
import { runWooCommerceImport } from '@nymbalhq/importers'
import { buildImportEnv } from './support/import-env.js'
import {
  importedProducts,
  loadRecordedStore,
  localMedia,
  recordedFetch,
  recordedImportOptions,
  type ImportEnv,
  type ImportedProduct,
  type RecordedStore,
} from './support/recorded-store.js'
import { copyStandIn, groundedCopy, withSomethingToWriteFrom } from './support/ai-copy.js'

// AI copy on recorded store A through the whole import: what each request carries, which products are asked about, and
// what a refused answer leaves behind and tells the merchant. The model is a script (support/ai-copy.ts); no provider
// is called. Needs `pnpm build`.

const dirs: string[] = []
afterEach(async () => {
  vi.unstubAllGlobals()
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true })
})

async function projectDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'nymbal-import-copy-'))
  dirs.push(dir)
  return dir
}

async function runImport(env: ImportEnv, store: RecordedStore, dir: string, ai: AiAdapter | null) {
  vi.stubGlobal('fetch', recordedFetch(store).fetch)
  const opts = recordedImportOptions(store, dir, { ai: ai !== null })
  const report = await runWooCommerceImport(opts, {
    services: env.services,
    repos: env.repos,
    adapters: { ...env.adapters, ai },
    media: localMedia(dir),
  })
  return { report, products: await importedProducts(env, opts.statePath) }
}

/** One import of `store` into a store of its own. */
async function importOnce(store: RecordedStore, ai: AiAdapter | null) {
  const env = await buildImportEnv()
  try {
    const dir = await projectDir()
    const run = await runImport(env, store, dir, ai)
    const names = new Map((await env.services.category.list()).map((c) => [c.id, c.slug]))
    const waiting = await env.services.proposals.list({ status: 'all', limit: 200 })
    return { ...run, categorySlugs: names, proposed: waiting.items.map((row) => row.args) }
  } finally {
    await env.close()
  }
}

/** A product with what differs between two imports of the same store left out: ids, timestamps, category ids. */
function comparable(p: ImportedProduct, categorySlugs: Map<string, string>) {
  const { id: _id, createdAt: _c, updatedAt: _u, categoryIds, variants, metadata, ...rest } = p
  const { syncedAt: _s, ...woocommerce } = metadata['woocommerce'] as Record<string, unknown>
  return {
    ...rest,
    categories: categoryIds.map((c) => categorySlugs.get(c)).sort(),
    variants: variants.map(
      ({ id: _vid, productId: _pid, createdAt: _vc, updatedAt: _vu, ...v }) => v,
    ),
    metadata: { ...metadata, woocommerce },
  }
}

const idsByName = (store: RecordedStore) =>
  new Map(store.products.map((p) => [p['name'] as string, p['id'] as number]))
const sorted = (ids: Iterable<number>) => [...ids].sort((a, b) => a - b)

const HANDMADE = JSON.stringify({
  description: 'Handmade in Italy by a small workshop.',
  shortDescription: 'Handmade in Italy.',
  seoTitle: 'Handmade in Italy',
  seoDescription:
    'Handmade in Italy by a small workshop, finished by hand and packed with care for you.',
})

describe('AI copy on recorded store A', () => {
  it('AC-2: answers claiming "handmade in Italy" leave every product deep-equal to an import without AI and propose nothing; report.enriched.withheld counts them and each is one enrichment warning with its WooCommerce id and the unsupported terms', async () => {
    const store = loadRecordedStore('store-a-gbp')
    const byName = idsByName(store)
    const plain = await importOnce(store, null)
    const model = copyStandIn(() => HANDMADE)
    const withAi = await importOnce(store, model.ai)

    expect(sorted(withAi.products.keys())).toEqual(sorted(plain.products.keys()))
    for (const [wcId, product] of withAi.products) {
      const before = plain.products.get(wcId)!
      expect(comparable(product, withAi.categorySlugs), `product ${wcId}`).toEqual(
        comparable(before, plain.categorySlugs),
      )
    }
    expect(withAi.proposed).toEqual([])
    const asked = model.requests.map((r) => byName.get(r.name))
    const warnings = withAi.report.warnings.filter((w) => w.phase === 'enrichment')
    expect(asked.length).toBe(withSomethingToWriteFrom(store).length)
    expect(withAi.report.enriched.withheld).toBe(asked.length)
    expect(withAi.report.enriched.proposed).toBe(0)
    expect(warnings.map((w) => Number(w.id)).sort((a, b) => a - b)).toEqual(
      sorted(asked as number[]),
    )
    for (const w of warnings) {
      expect(w.message, w.id).toMatch(/^AI copy not saved \(.+\): the imported text was kept$/)
      expect([/handmade/.test(w.message), /italy/i.test(w.message)], w.id).toEqual([true, true])
    }
  })

  it('AC-5: the products asked about are exactly those with a description, a short description, an option or an attribute, and every other imported product counts in noSource', async () => {
    const store = loadRecordedStore('store-a-gbp')
    const byName = idsByName(store)
    const model = copyStandIn((name) => JSON.stringify(groundedCopy(name)))

    const { report, products } = await importOnce(store, model.ai)

    const expected = withSomethingToWriteFrom(store).filter((id) => products.has(id))
    expect(sorted(model.requests.map((r) => byName.get(r.name)!))).toEqual(sorted(expected))
    expect(report.enriched.noSource).toBe(products.size - expected.length)
    expect(report.enriched.proposed).toBe(expected.length)
  })

  it('AC-3: the request for Organic T-shirt (30) holds its description, its Colour and Size options, Material: Organic cotton and its category, and not the Fit: Regular the shop hides, its tags or custom fields; "organic cotton" is proposed for it, while "an organic canvas tote" for Canvas Tote (14), whose only "Organic" is a tag, is withheld with a warning naming organic and nothing else', async () => {
    const store = loadRecordedStore('store-a-gbp')
    const tee = {
      description: 'A classic crew neck in organic cotton, cut for easy wear.',
      shortDescription: 'Crew neck tee in organic cotton.',
      seoTitle: 'Organic T-shirt with a crew neck',
      seoDescription:
        'Organic T-shirt with a classic crew neck, cut from cotton for easy wear, in blue or red, sizes S and M.',
    }
    const tote = {
      description: 'An organic canvas tote with a flat base.',
      shortDescription: 'Heavy canvas tote.',
      seoTitle: 'Canvas Tote with a flat base',
      seoDescription:
        'Canvas Tote: a heavy tote with a flat base, sized for books, a laptop and the weekly shop.',
    }
    const model = copyStandIn((name) =>
      name === 'Organic T-shirt'
        ? JSON.stringify(tee)
        : name === 'Canvas Tote'
          ? JSON.stringify(tote)
          : new Error('not this test'),
    )

    const { report, products, proposed } = await importOnce(store, model.ai)

    const sent = model.requests.find((r) => r.name === 'Organic T-shirt')?.user ?? ''
    const lines = sent.split('\n').map((l) => l.trim())
    const variations = store.variations[30]!.map((v) =>
      (v['attributes'] as Array<{ name: string; option: string }>).map((a) => [a.name, a.option]),
    )
    expect(
      [
        'Description: A classic crew neck.',
        '- Material: Organic cotton',
        'Categories: T-shirts',
        ...variations.map(
          (opts) =>
            `- ${opts.map(([, o]) => o).join(' / ')} (${opts.map(([n, o]) => `${n}: ${o}`).join(', ')})`,
        ),
      ].filter((line) => !lines.includes(line)),
      sent,
    ).toEqual([])
    expect(
      ['Fit', 'Regular', 'Bestseller', 'Portugal', 'TSHIRT', '6.10'].filter((t) =>
        sent.includes(t),
      ),
    ).toEqual([])

    expect(proposed).toEqual([{ id: products.get(30)!.id, ...tee }])
    expect(
      report.warnings
        .filter((w) => w.phase === 'enrichment' && w.id === '14')
        .map((w) => w.message),
    ).toEqual(['AI copy not saved (unsupported claim: organic): the imported text was kept'])
  })
})
