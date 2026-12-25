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
  type ImportedProduct,
  type RecordedStore,
} from './support/recorded-store.js'
import { copyStandIn, groundedCopy } from './support/ai-copy.js'

// What the mapper keeps of a product in metadata.woocommerce when recorded store A is imported with a scripted model
// whose copy passes every check. Needs `pnpm build`.

const enrichingAi: AiAdapter = copyStandIn((name) => JSON.stringify(groundedCopy(name))).ai

const dirs: string[] = []
afterEach(async () => {
  vi.unstubAllGlobals()
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true })
})

async function importStore(store: RecordedStore) {
  const dir = await mkdtemp(join(tmpdir(), 'nymbal-enrich-'))
  dirs.push(dir)
  const env = await buildImportEnv()
  try {
    vi.stubGlobal('fetch', recordedFetch(store).fetch)
    const opts = recordedImportOptions(store, dir, { ai: true })
    const report = await runWooCommerceImport(opts, {
      services: env.services,
      repos: env.repos,
      adapters: { ...env.adapters, ai: enrichingAi },
      media: localMedia(dir),
    })
    return { report, products: await importedProducts(env, opts.statePath) }
  } finally {
    await env.close()
  }
}

const woo = (p: ImportedProduct) => p.metadata['woocommerce'] as Record<string, unknown>

describe('AI enrichment and the imported metadata', () => {
  it('AC-8: public custom fields arrive under metadata.woocommerce.meta, a repeated key as its values in order, and "_" keys do not', async () => {
    const store = loadRecordedStore('store-a-gbp')
    const { products } = await importStore(store)
    expect(products.size).toBe(store.products.length)
    for (const wc of store.products) {
      const entries = wc['meta_data'] as Array<{ key: string; value: unknown }>
      const expected: Record<string, unknown> = {}
      for (const key of new Set(entries.map((e) => e.key))) {
        if (key.startsWith('_')) continue
        const values = entries.filter((e) => e.key === key).map((e) => e.value)
        expected[key] = values.length === 1 ? values[0] : values
      }
      const meta = woo(products.get(wc['id'] as number)!)['meta']
      expect(meta, `product ${wc['id'] as number}`).toEqual(expected)
    }
  })
})
