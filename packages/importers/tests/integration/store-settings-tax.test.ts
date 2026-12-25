import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runWooCommerceImport } from '@nymbalhq/importers'
import { buildImportEnv } from './support/import-env.js'
import {
  json,
  loadRecordedStore,
  localMedia,
  recordedFetch,
  recordedImportOptions,
} from './support/recorded-store.js'

// Whether WooCommerce's prices include tax (`woocommerce_prices_include_tax` in its `tax` settings group) against the
// Nymbal store's `store.pricesIncludeTax`, which the import is given. Prices are copied as WooCommerce lists them, so
// when the two disagree the merchant is told once; when they agree, when the group cannot be read, or when the caller
// gives no flag, nothing is said and the import runs as it does today. Store A (recorded), whose general and products
// settings are read as recorded. Needs `pnpm build`.

const store = loadRecordedStore('store-a-gbp')
const FLAG = 'store.pricesIncludeTax'

let dir: string | undefined
afterEach(async () => {
  vi.unstubAllGlobals()
  if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  dir = undefined
})

/** WooCommerce's `tax` settings group: its inclusive-prices setting as `yes` or `no`, or a refusal by status. */
type TaxGroup = 'yes' | 'no' | 401 | 404

function taxAnswer(group: TaxGroup): Response {
  if (typeof group === 'number') {
    return json(
      { code: 'woocommerce_rest_cannot_view', message: 'Sorry, you cannot list resources.' },
      group,
    )
  }
  return json([
    { id: 'woocommerce_prices_include_tax', value: group },
    { id: 'woocommerce_tax_based_on', value: 'shipping' },
    { id: 'woocommerce_tax_round_at_subtotal', value: 'no' },
  ])
}

async function importWith(group: TaxGroup, pricesIncludeTax: boolean | undefined) {
  dir = await mkdtemp(join(tmpdir(), 'nymbal-settings-tax-'))
  const env = await buildImportEnv()
  try {
    vi.stubGlobal(
      'fetch',
      recordedFetch(store, {
        override: (path) => (path === '/settings/tax' ? taxAnswer(group) : undefined),
      }).fetch,
    )
    const opts = {
      ...recordedImportOptions(store, dir),
      ...(pricesIncludeTax !== undefined && { pricesIncludeTax }),
    }
    const report = await runWooCommerceImport(opts, {
      services: env.services,
      repos: env.repos,
      adapters: env.adapters,
      media: localMedia(dir),
    })
    return {
      errors: report.errors.length,
      products: report.imported.products,
      settings: report.warnings
        .filter((w) => w.phase === 'settings')
        .map((w) => ({
          flag: w.message.includes(FLAG),
          woo: /WooCommerce's prices (include|exclude) tax/.exec(w.message)?.[1],
          store: /store\.pricesIncludeTax is (true|false)/.exec(w.message)?.[1],
        })),
    }
  } finally {
    await env.close()
    await rm(dir, { recursive: true, force: true })
    dir = undefined
  }
}

describe("WooCommerce's inclusive prices against the store's", () => {
  it("AC-9: one settings warning naming store.pricesIncludeTax, what WooCommerce's prices do and what the store says, when WooCommerce says yes and the store false, or no and true; none when they agree, when the tax group answers 401 or 404, or when no flag is given; and every import imports the whole catalogue", async () => {
    type Said = { flag: boolean; woo: string; store: string }
    const cases: Array<[TaxGroup, boolean | undefined, Said[]]> = [
      ['yes', false, [{ flag: true, woo: 'include', store: 'false' }]],
      ['no', true, [{ flag: true, woo: 'exclude', store: 'true' }]],
      ['yes', true, []],
      ['no', false, []],
      [401, false, []],
      [404, true, []],
      ['yes', undefined, []],
    ]
    const seen = []
    for (const [group, flag] of cases) seen.push([group, flag, await importWith(group, flag)])

    expect(seen).toEqual(
      cases.map(([group, flag, settings]) => [
        group,
        flag,
        { errors: 0, products: store.products.length, settings },
      ]),
    )
  }, 180_000)
})
