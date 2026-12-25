import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadState, runWooCommerceImport, type ImportReport } from '@nymbalhq/importers'
import type { ServiceRegistry } from '@nymbalhq/platform'
import {
  importDeps,
  importOptions,
  importStore,
  openStoreApp,
  type StoreApp,
} from './support/store-app.js'
import { wooStoreFetch, type Rec, type WooStore } from './support/woo-store.js'

// A WooCommerce tax class arrives as the product's tax code, read back through the product service of a store built
// from the platform's dist (`pnpm build` first), and the report tells the merchant once per code how many products
// carry it and that the code needs a rate under commerce.tax.rates[].codes, or it is taxed at the standard rate.

afterEach(() => {
  vi.unstubAllGlobals()
})

const RATES_KEY = 'commerce.tax.rates[].codes'

function product(id: number, sku: string, taxClass: string, over: Rec = {}): Rec {
  return {
    id,
    name: `product ${sku}`,
    slug: `product-${sku.toLowerCase()}`,
    type: 'simple',
    status: 'publish',
    description: '',
    short_description: '',
    sku,
    regular_price: '12.00',
    sale_price: '',
    stock_quantity: 4,
    tax_status: 'taxable',
    tax_class: taxClass,
    categories: [],
    images: [],
    attributes: [],
    variations: [],
    meta_data: [],
    downloadable: false,
    virtual: false,
    weight: '',
    dimensions: { length: '', width: '', height: '' },
    ...over,
  }
}

function variation(id: number, sku: string, taxClass: string): Rec {
  return {
    id,
    sku,
    regular_price: '15.00',
    sale_price: '',
    stock_quantity: 3,
    status: 'publish',
    tax_status: 'taxable',
    tax_class: taxClass,
    attributes: [{ id: 1, name: 'Size', option: sku }],
    weight: '',
    dimensions: { length: '', width: '', height: '' },
  }
}

function store(products: Rec[], variations: Record<number, Rec[]> = {}): WooStore {
  return { categories: [], products, variations, customers: [], orders: [], reviews: [] }
}

/**
 * Three products of class reduced-rate, one of zero-rate and five at the standard rate, the last a variable product
 * one of whose variations is zero-rated: the code it carries is a variation's alone.
 */
const CATALOGUE = store(
  [
    product(1, 'RR-A', 'reduced-rate'),
    product(2, 'RR-B', 'reduced-rate'),
    product(3, 'RR-C', 'reduced-rate'),
    product(4, 'ZR-A', 'zero-rate'),
    product(5, 'STD-A', ''),
    product(6, 'STD-B', ''),
    product(7, 'STD-C', ''),
    product(8, 'STD-D', ''),
    product(9, 'VAR', '', { type: 'variable', variations: [901, 902], stock_quantity: null }),
  ],
  { 9: [variation(901, 'VAR-PLAIN', ''), variation(902, 'VAR-ZERO', 'zero-rate')] },
)

/** Each product's code and its variants' codes, by its WooCommerce SKU, read back through the product service. */
async function storedCodes(env: StoreApp): Promise<Record<string, unknown>> {
  const state = (await loadState(env.statePath))!
  const out: Record<string, unknown> = {}
  for (const id of Object.values(state.wcToNymbalProduct)) {
    const p = await env.app.services.product.getById(id)
    const sku = (p.metadata['woocommerce'] as { sku: string }).sku
    out[sku] = {
      product: p.taxCode ?? null,
      variants: p.variants.map((v) => [v.sku, v.taxCode ?? null]).sort(),
    }
  }
  return out
}

const taxWarnings = (report: ImportReport) => report.warnings.filter((w) => w.phase === 'tax')
const key = (w: { phase: string; id?: string; message: string }) =>
  JSON.stringify([w.phase, w.id ?? null, w.message])

/** A number standing alone in a message: "3 products", not the 3 of "V-30". */
const countIn = (message: string, n: number) => new RegExp(`(^|[^\\d-])${n}(?!\\d)`).test(message)

/** The services with every product create after the `limit`-th held forever, as a process stopped there. */
function createsStoppedAfter(services: ServiceRegistry, limit: number) {
  let started = 0
  let reached!: () => void
  const stopped = new Promise<void>((resolve) => {
    reached = resolve
  })
  const product = new Proxy(services.product, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver) as unknown
      if (typeof value !== 'function') return value
      const bound = (value as (...a: unknown[]) => Promise<unknown>).bind(target)
      if (prop !== 'create') return bound
      return (...args: unknown[]) => {
        started += 1
        if (started > limit) {
          reached()
          return new Promise(() => undefined)
        }
        return bound(...args)
      }
    },
  })
  return { services: { ...services, product } as ServiceRegistry, stopped }
}

describe('tax classes arrive as tax codes, and the report says so once per code', () => {
  it("AC-8: three reduced-rate products, one zero-rate and five standard read back with their codes (a variation's own code on its variant), and the report has exactly two tax warnings, each naming its code, how many products carry it (a code a variation alone carries counted) and the commerce.tax.rates[].codes key", async () => {
    const env = await openStoreApp()
    try {
      const report = await importStore(env, { store: CATALOGUE, entities: ['products'] })
      const warnings = taxWarnings(report)
      // Each code's warnings, as [names its count, names the config key, names the SKU that carries it as a variant
      // code of its own]: one warning per code.
      const about = (code: string, count: number) =>
        warnings
          .filter((w) => w.message.includes(code))
          .map((w) => [
            countIn(w.message, count),
            w.message.includes(RATES_KEY),
            w.message.includes('VAR-ZERO'),
          ])

      expect({
        errors: report.errors,
        codes: await storedCodes(env),
        warnings: warnings.length,
        reducedRate: about('reduced-rate', 3),
        zeroRate: about('zero-rate', 2),
      }).toEqual({
        errors: [],
        codes: {
          'RR-A': { product: 'reduced-rate', variants: [['RR-A', null]] },
          'RR-B': { product: 'reduced-rate', variants: [['RR-B', null]] },
          'RR-C': { product: 'reduced-rate', variants: [['RR-C', null]] },
          'ZR-A': { product: 'zero-rate', variants: [['ZR-A', null]] },
          'STD-A': { product: null, variants: [['STD-A', null]] },
          'STD-B': { product: null, variants: [['STD-B', null]] },
          'STD-C': { product: null, variants: [['STD-C', null]] },
          'STD-D': { product: null, variants: [['STD-D', null]] },
          VAR: {
            product: null,
            variants: [
              ['VAR-PLAIN', null],
              ['VAR-ZERO', 'zero-rate'],
            ],
          },
        },
        warnings: 2,
        reducedRate: [[true, true, false]],
        zeroRate: [[true, true, true]],
      })
    } finally {
      await env.close()
    }
  }, 120_000)

  it("AC-8: property: an import stopped before its (k+1)-th product create and resumed reports the tax warnings of an import never stopped, the whole import's counts", async () => {
    const run = async (env: StoreApp, services: ServiceRegistry) => {
      vi.stubGlobal('fetch', wooStoreFetch(CATALOGUE).fetch)
      return runWooCommerceImport(
        { ...importOptions(env, { store: CATALOGUE, entities: ['products'] }) },
        { ...importDeps(env), services },
      )
    }
    const whole = await (async () => {
      const env = await openStoreApp()
      try {
        return taxWarnings(await run(env, env.app.services))
          .map(key)
          .sort()
      } finally {
        await env.close()
      }
    })()

    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: CATALOGUE.products.length - 1 }), async (k) => {
        const env = await openStoreApp()
        try {
          const { services, stopped } = createsStoppedAfter(env.app.services, k)
          const first = run(env, services)
          first.catch(() => undefined)
          await Promise.race([stopped, first])

          const resumed = await run(env, env.app.services)
          expect({ whole: whole.length, resumed: taxWarnings(resumed).map(key).sort() }).toEqual({
            whole: 2,
            resumed: whole,
          })
        } finally {
          await env.close()
        }
      }),
      { numRuns: 4, examples: [[1], [CATALOGUE.products.length - 1]] },
    )
  }, 240_000)

  it('AC-5: a product whose class is 65 characters long imports with no code and one warning that names the class and the product, while one of 64 characters keeps its class as its code', async () => {
    const long = 'x'.repeat(65)
    const limit = 'y'.repeat(64)
    const env = await openStoreApp()
    try {
      const report = await importStore(env, {
        store: store([product(31, 'LONG-A', long), product(32, 'LIMIT-A', limit)]),
        entities: ['products'],
      })
      const codes = await storedCodes(env)
      const naming = report.warnings.filter((w) => w.message.includes(long))

      expect({
        long: codes['LONG-A'],
        limit: codes['LIMIT-A'],
        naming: naming.map((w) => w.id === '31' || w.message.includes('LONG-A')),
      }).toEqual({
        long: { product: null, variants: [['LONG-A', null]] },
        limit: { product: limit, variants: [['LIMIT-A', null]] },
        naming: [true],
      })
    } finally {
      await env.close()
    }
  }, 120_000)

  it('AC-6: under a variable product of class reduced-rate, the variation at "" (a standard rate no code can say) is named by one warning, and the variation that inherits reduced-rate by none', async () => {
    const env = await openStoreApp()
    try {
      const report = await importStore(env, {
        store: store(
          [
            product(40, 'TEA', 'reduced-rate', {
              type: 'variable',
              variations: [401, 402, 403],
              stock_quantity: null,
            }),
          ],
          {
            40: [
              variation(401, 'TEA-INHERITS', 'reduced-rate'),
              variation(402, 'TEA-ZERO', 'zero-rate'),
              variation(403, 'TEA-STANDARD', ''),
            ],
          },
        ),
        entities: ['products'],
      })
      const naming = (sku: string) => report.warnings.filter((w) => w.message.includes(sku)).length

      expect({
        errors: report.errors,
        standard: naming('TEA-STANDARD'),
        inherits: naming('TEA-INHERITS'),
      }).toEqual({ errors: [], standard: 1, inherits: 0 })
    } finally {
      await env.close()
    }
  }, 120_000)
})
