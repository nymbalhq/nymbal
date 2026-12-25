import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadState } from '@nymbalhq/importers'
import { importStore, openStoreApp } from './support/store-app.js'
import type { Rec, WooStore } from './support/woo-store.js'
import { CURRENCIES, moneyDraft, orderMoney } from './support/wc-orders.js'
import {
  importedMoney,
  moneyOf,
  orderRecord,
  withPricesIncludeTax,
} from './support/wc-inclusive.js'

// An order placed at tax-inclusive prices and one at exclusive prices, through the whole import on a store built from
// the platform's dist (`pnpm build` first), read back through the store's order service.

afterEach(() => {
  vi.unstubAllGlobals()
})

const INCLUSIVE = 7001
const EXCLUSIVE = 7002
const REFS = [
  { productId: 100, variationId: 0, sku: 'TEE-1' },
  { productId: 101, variationId: 0, sku: 'CAP-1' },
]

function product(id: number, sku: string): Rec {
  return {
    id,
    name: `product ${sku}`,
    slug: `product-${id}`,
    type: 'simple',
    status: 'publish',
    description: '',
    short_description: '',
    sku,
    regular_price: '10.00',
    sale_price: '',
    categories: [],
    images: [],
    attributes: [],
    variations: [],
    meta_data: [],
    downloadable: false,
    virtual: false,
    weight: '',
    dimensions: { length: '', width: '', height: '' },
  }
}

describe('orders at inclusive and exclusive prices through the import', () => {
  it("AC-4: property: of one inclusive and one exclusive order, the first is stored with pricesIncludeTax true and gross lines, the second net as before, and both totals are WooCommerce's", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...CURRENCIES),
        moneyDraft,
        moneyDraft,
        async (currency, inclusiveDraft, exclusiveDraft) => {
          const orders = [
            orderRecord(INCLUSIVE, {
              currency,
              ...withPricesIncludeTax(orderMoney(inclusiveDraft, currency, REFS), currency, true),
            }),
            orderRecord(EXCLUSIVE, {
              currency,
              ...withPricesIncludeTax(orderMoney(exclusiveDraft, currency, REFS), currency, false),
            }),
          ]
          const source: WooStore = {
            categories: [],
            products: [product(100, 'TEE-1'), product(101, 'CAP-1')],
            variations: {},
            customers: [],
            orders,
            reviews: [],
          }
          const env = await openStoreApp()
          try {
            const report = await importStore(env, {
              store: source,
              entities: ['products', 'orders'],
            })
            const state = (await loadState(env.statePath))!
            const stored = []
            for (const wc of orders) {
              const id = state.wcToNymbalOrder[String(wc['id'])]
              stored.push(
                id === undefined ? null : moneyOf(await env.app.services.order.getById(id)),
              )
            }

            expect({ errors: report.errors, stored }).toEqual({
              errors: [],
              stored: orders.map((wc) => importedMoney(wc, currency)),
            })
          } finally {
            await env.close()
          }
        },
      ),
      { numRuns: 4 },
    )
  }, 240_000)
})
