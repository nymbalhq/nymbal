import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  NotFoundError,
  type Category,
  type Customer,
  type Order,
  type ProductSnapshot,
  type ProposalView,
  type Review,
  type Variant,
} from '@nymbalhq/types'
import { previewOf, storePreviewReads, type PreviewReads } from './proposal-preview.js'

// An admin approves an agent's write from its card: each value as it is now beside what the write would make it. A wrong
// current value or a wrong sum is an approval of something the admin never saw. What the write acts on is the view's own
// target (proposal-target.test.ts), never the preview's.

function variantOf(over: Partial<Variant> = {}): Variant {
  return {
    id: 'var_large',
    productId: 'prod_tee',
    sku: 'TEE-L',
    name: 'Large',
    priceMinor: 2500,
    compareAtPriceMinor: 3000,
    weightGrams: null,
    dimensions: null,
    stock: 7,
    lowStockThreshold: 2,
    options: [],
    status: 'active',
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    ...over,
  }
}

function productOf(over: Partial<ProductSnapshot> = {}): ProductSnapshot {
  return {
    id: 'prod_tee',
    slug: 'tee',
    name: 'Tee',
    description: 'A tee',
    shortDescription: 'Tee',
    status: 'active',
    type: 'variable',
    seoTitle: 'Tee | Store',
    seoDescription: 'Buy a tee',
    media: [{ url: 'https://cdn.example/a.jpg', altText: 'front', position: 0 }],
    metadata: { fabric: 'cotton', fit: 'regular' },
    categoryIds: ['cat_tops', 'cat_new'],
    variants: [
      variantOf(),
      variantOf({ id: 'var_small', name: 'Small', sku: 'TEE-S', priceMinor: 2000 }),
    ],
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    ...over,
  }
}

function orderOf(over: Partial<Order> = {}): Order {
  return {
    id: 'ord_1',
    orderNumber: '1001',
    status: 'processing',
    currency: 'EUR',
    refundedMinor: 500,
    ...over,
  } as Order
}

function categoryOf(over: Partial<Category> = {}): Category {
  return {
    id: 'cat_bags',
    parentId: 'cat_travel',
    name: 'Bags',
    slug: 'bags',
    description: 'Bags to carry',
    seoTitle: 'Bags | Store',
    seoDescription: 'Buy a bag',
    guide: 'Pick a bag.',
    position: 3,
    createdAt: '2026-11-01T00:00:00.000Z',
    ...over,
  }
}

function viewOf(
  command: string,
  args: Record<string, unknown>,
  over: Partial<ProposalView> = {},
): ProposalView {
  return {
    id: 'prop_1',
    tool: 'tool',
    title: 'title',
    command,
    args,
    handles: [],
    idempotencyKey: null,
    status: 'pending',
    proposer: { userId: null, agent: { name: 'agent' } },
    correlationId: 'corr',
    createdAt: '2026-11-01T00:00:00.000Z',
    ...over,
  }
}

/** Reads over fixed records, each found by exactly the id it is keyed by. */
function readsOf(
  records: {
    products?: Record<string, ProductSnapshot>
    variants?: Record<string, { variant: Variant; productName: string }>
    orders?: Record<string, Order>
    categories?: Category[]
  } = {},
  currency = 'GBP',
): PreviewReads {
  return {
    currency,
    product: async (key) => records.products?.[key] ?? null,
    variant: async (key) => records.variants?.[key] ?? null,
    order: async (key) => records.orders?.[key] ?? null,
    category: async (id: string) => records.categories?.find((c) => c.id === id) ?? null,
    customer: async () => null,
    review: async () => null,
  }
}

const tee = productOf()
const productReads = readsOf({ products: { [tee.id]: tee } })

describe('previewOf: which proposals carry a preview', () => {
  it('a pending proposal of each previewed command is previewed; the same proposal once decided, or another command, is not', async () => {
    const reads = readsOf({
      products: { [tee.id]: tee },
      variants: { var_large: { variant: variantOf(), productName: 'Tee' } },
      orders: { ord_1: orderOf() },
      categories: [categoryOf()],
    })
    const cases: Array<[string, Record<string, unknown>]> = [
      ['product.update', { id: tee.id, name: 'New' }],
      ['inventory.adjust', { variantId: 'var_large', delta: 1 }],
      ['order.refund', { id: 'ord_1', amountMinor: 100 }],
      ['order.cancel', { id: 'ord_1' }],
      ['category.update', { id: 'cat_bags', name: 'New' }],
    ]
    for (const [command, args] of cases) {
      const pending = await previewOf(viewOf(command, args), reads)
      expect(pending?.changes.length, command).toBe(1)
      for (const status of ['approved', 'rejected', 'applied', 'failed'] as const) {
        expect(
          await previewOf(viewOf(command, args, { status }), reads),
          `${command} ${status}`,
        ).toBeUndefined()
      }
    }
    expect(
      await previewOf(viewOf('product.create', { id: tee.id, name: 'New' }), reads),
    ).toBeUndefined()
  })
})

describe('previewOf: product.update', () => {
  it('lists only the fields the write sends, each beside its value now, in the form order', async () => {
    const preview = await previewOf(
      viewOf('product.update', {
        seoTitle: 'Tee!',
        id: tee.id,
        name: 'Tee v2',
        status: 'archived',
      }),
      productReads,
    )
    expect(preview).toEqual({
      changes: [
        { label: 'Name', kind: 'value', current: tee.name, proposed: 'Tee v2' },
        { label: 'Status', kind: 'value', current: tee.status, proposed: 'archived' },
        { label: 'SEO title', kind: 'value', current: tee.seoTitle, proposed: 'Tee!' },
      ],
      currency: 'GBP',
    })
  })

  it('every scalar field sent is listed with its current value; a value that is neither text nor a number reads as none', async () => {
    const args = {
      id: tee.id,
      name: 'n',
      description: 'd',
      shortDescription: 's',
      status: 'draft',
      type: 'simple',
      seoTitle: 't',
      seoDescription: { not: 'text' },
    }
    const preview = await previewOf(viewOf('product.update', args), productReads)
    expect(preview?.changes.map((c) => [c.label, c.current, c.proposed])).toEqual([
      ['Name', tee.name, 'n'],
      ['Description', tee.description, 'd'],
      ['Short description', tee.shortDescription, 's'],
      ['Status', tee.status, 'draft'],
      ['Type', tee.type, 'simple'],
      ['SEO title', tee.seoTitle, 't'],
      ['SEO description', tee.seoDescription, null],
    ])
  })

  it('a price change shows each named variant’s price now beside the new one, and its compare-at price only when sent', async () => {
    const [large, small] = tee.variants
    const preview = await previewOf(
      viewOf('product.update', {
        id: tee.id,
        variants: [
          { id: large!.id, priceMinor: large!.priceMinor - 500, compareAtPriceMinor: null },
          { id: small!.id, priceMinor: { amount: 1 } },
          'not a variant',
        ],
      }),
      productReads,
    )
    expect(preview?.changes).toEqual([
      {
        label: `Price of ${large!.name}`,
        kind: 'money',
        current: large!.priceMinor,
        proposed: large!.priceMinor - 500,
      },
      {
        label: `Compare-at price of ${large!.name}`,
        kind: 'money',
        current: large!.compareAtPriceMinor,
        proposed: null,
      },
      {
        label: `Price of ${small!.name}`,
        kind: 'money',
        current: small!.priceMinor,
        proposed: null,
      },
    ])
  })

  it('a variant the product does not have is listed by its id with no current price', async () => {
    const preview = await previewOf(
      viewOf('product.update', {
        id: tee.id,
        variants: [{ id: 'var_gone', priceMinor: 999, compareAtPriceMinor: 1 }],
      }),
      productReads,
    )
    expect(preview?.changes).toEqual([
      { label: 'Variant var_gone', kind: 'money', current: null, proposed: 999 },
    ])
  })

  it('a variants field that is not a list changes no price', async () => {
    const preview = await previewOf(
      viewOf('product.update', {
        id: tee.id,
        variants: { id: tee.variants[0]!.id, priceMinor: 1 },
      }),
      productReads,
    )
    expect(preview).toEqual({ changes: [], currency: 'GBP' })
  })

  // After the variant tests: a fault that reads a string as a record recurses without end in the collections' compare,
  // so a test that fails on it without comparing collections has to run first.
  it('collections read as counts, changed only when their contents differ, whatever the key order', async () => {
    const preview = await previewOf(
      viewOf('product.update', {
        id: tee.id,
        categoryIds: [...tee.categoryIds, 'cat_sale'],
        metadata: { fit: 'regular', fabric: 'cotton' },
        media: [...tee.media],
      }),
      productReads,
    )
    expect(preview?.changes).toEqual([
      {
        label: 'Media',
        kind: 'collection',
        current: tee.media.length,
        proposed: tee.media.length,
        changed: false,
      },
      { label: 'Metadata', kind: 'collection', current: 2, proposed: 2, changed: false },
      {
        label: 'Categories',
        kind: 'collection',
        current: tee.categoryIds.length,
        proposed: tee.categoryIds.length + 1,
        changed: true,
      },
    ])
  })

  it('a collection of the same size with other contents is changed; one cleared to nothing counts zero', async () => {
    const preview = await previewOf(
      viewOf('product.update', {
        id: tee.id,
        metadata: { fabric: 'linen', fit: 'regular' },
        media: null,
      }),
      productReads,
    )
    const [media, metadata] = preview!.changes
    expect(media).toEqual({
      label: 'Media',
      kind: 'collection',
      current: 1,
      proposed: 0,
      changed: true,
    })
    expect(metadata!.proposed).toBe(metadata!.current)
    expect(metadata!.changed).toBe(true)
  })

  it('a product that does not exist answers no changes, in the store currency', async () => {
    for (const args of [{ id: 'prod_gone', name: 'x' }, { name: 'x' }]) {
      expect(await previewOf(viewOf('product.update', args), productReads)).toEqual({
        changes: [],
        currency: 'GBP',
      })
    }
  })
})

describe('previewOf: product.update of a brand and GTINs', () => {
  const GTIN_A = '4006381333931'
  const GTIN_B = '036000291452'
  const branded = productOf({
    brand: 'Acme',
    variants: [
      variantOf({ gtin: GTIN_A }),
      variantOf({ id: 'var_small', name: 'Small', sku: 'TEE-S', priceMinor: 2000, gtin: null }),
    ],
  })
  const reads = readsOf({ products: { [branded.id]: branded } })
  const rows = async (args: Record<string, unknown>) =>
    (await previewOf(viewOf('product.update', { id: branded.id, ...args }), reads))?.changes ?? []

  it('AC-11: a brand sent is listed as Brand, its value now beside the proposed one, after the other scalar fields and before the collections; the same args without it list no Brand row and are otherwise the same', async () => {
    const args = { seoDescription: 'Buy a better tee', brand: 'Northwind', media: [] }
    const { brand: _brand, ...without } = args
    const withBrand = await rows(args)

    expect(withBrand.map((c) => c.label)).toEqual(['SEO description', 'Brand', 'Media'])
    expect(withBrand.find((c) => c.label === 'Brand')).toEqual({
      label: 'Brand',
      kind: 'value',
      current: 'Acme',
      proposed: 'Northwind',
    })
    expect(await rows(without)).toEqual(withBrand.filter((c) => c.label !== 'Brand'))
  })

  it("AC-11: a variants entry holding gtin lists GTIN of <variant name> after that variant's price rows, its GTIN now beside the proposed one and none for null; entries without gtin list no GTIN row and are otherwise the same", async () => {
    const [large, small] = branded.variants as [Variant, Variant]
    const variants = [
      { id: large.id, priceMinor: large.priceMinor, compareAtPriceMinor: null, gtin: null },
      { id: small.id, priceMinor: small.priceMinor, gtin: GTIN_B },
    ]
    const withGtin = await rows({ variants })
    const withoutGtin = await rows({ variants: variants.map(({ gtin: _gtin, ...rest }) => rest) })

    expect(withGtin.map((c) => c.label)).toEqual([
      `Price of ${large.name}`,
      `Compare-at price of ${large.name}`,
      `GTIN of ${large.name}`,
      `Price of ${small.name}`,
      `GTIN of ${small.name}`,
    ])
    expect(withGtin.filter((c) => c.label.startsWith('GTIN of '))).toEqual([
      { label: `GTIN of ${large.name}`, kind: 'value', current: GTIN_A, proposed: null },
      { label: `GTIN of ${small.name}`, kind: 'value', current: null, proposed: GTIN_B },
    ])
    expect(withoutGtin).toEqual(withGtin.filter((c) => !c.label.startsWith('GTIN of ')))
  })

  it('a variants entry with no price lists only the fields it holds, no price row', async () => {
    const small = branded.variants[1]!
    expect(await rows({ variants: [{ id: small.id, gtin: GTIN_B }] })).toEqual([
      { label: `GTIN of ${small.name}`, kind: 'value', current: null, proposed: GTIN_B },
    ])
  })
})

describe('previewOf: category.update', () => {
  const travel = categoryOf({ id: 'cat_travel', name: 'Travel', parentId: null })
  const sale = categoryOf({ id: 'cat_sale', name: 'Sale', parentId: null })
  const bags = categoryOf()
  const reads = readsOf({ categories: [bags, travel, sale] })
  const read = (args: Record<string, unknown>) => previewOf(viewOf('category.update', args), reads)
  const parentRow = async (id: string, parentId: string | null) =>
    (await read({ id, parentId }))?.changes.map((c) => [c.label, c.current, c.proposed])

  // Kills: a card that shows ids, a label beside another field's value, or a field changed and not shown.
  it('AC-13: a write of all seven fields lists each in the form’s order whatever order they were sent in, its value now beside the proposed one, the parents by name', async () => {
    const args = {
      guide: 'Pick a better bag.',
      seoDescription: 'Buy a better bag',
      seoTitle: 'Better bags',
      position: 0,
      parentId: sale.id,
      description: 'Better bags to carry',
      name: 'Better bags',
      id: bags.id,
    }
    const preview = await read(args)

    expect(preview).toEqual({
      changes: [
        ['Name', bags.name, args.name],
        ['Description', bags.description, args.description],
        ['Parent', travel.name, sale.name],
        ['Position', bags.position, args.position],
        ['SEO title', bags.seoTitle, args.seoTitle],
        ['SEO description', bags.seoDescription, args.seoDescription],
        ['Buying guide', bags.guide, args.guide],
      ].map(([label, current, proposed]) => ({ label, kind: 'value', current, proposed })),
      currency: 'GBP',
    })
    // A field not sent has no row, and the others' rows are the same.
    const { description: _description, position: _position, ...some } = args
    expect((await read(some))?.changes).toEqual(
      preview!.changes.filter((c) => c.label !== 'Description' && c.label !== 'Position'),
    )
  })

  it('AC-13: a parent is none for the top level on either side, and shown by its id only when that names no category', async () => {
    const orphan = categoryOf({ id: 'cat_orphan', parentId: 'cat_gone' })
    const [toTop, fromTop, toUnknown] = [
      await parentRow(bags.id, null),
      await parentRow(travel.id, sale.id),
      await parentRow(bags.id, 'cat_unknown'),
    ]
    expect([toTop, fromTop, toUnknown]).toEqual([
      [['Parent', travel.name, null]],
      [['Parent', null, sale.name]],
      [['Parent', travel.name, 'cat_unknown']],
    ])
    const lost = await previewOf(
      viewOf('category.update', { id: orphan.id, parentId: travel.id }),
      readsOf({ categories: [orphan, travel] }),
    )
    expect(lost?.changes.map((c) => [c.current, c.proposed])).toEqual([['cat_gone', travel.name]])
  })

  it('AC-13: a category that does not exist answers no changes, in the store currency', async () => {
    for (const args of [{ id: 'cat_gone', name: 'x', parentId: travel.id }, { name: 'x' }]) {
      expect(await read(args)).toEqual({ changes: [], currency: 'GBP' })
    }
  })
})

describe('previewOf: inventory.adjust', () => {
  const large = variantOf()
  const reads = readsOf({ variants: { [large.id]: { variant: large, productName: 'Tee' } } }, 'USD')

  it('the stock after is the stock now plus the delta, and the preview holds nothing else', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: -1000, max: 1000 }), async (delta) => {
        const preview = await previewOf(
          viewOf('inventory.adjust', { variantId: large.id, delta }),
          reads,
        )
        expect(Object.keys(preview!).sort()).toEqual(['changes', 'currency'])
        const [stock] = preview!.changes
        expect(stock).toMatchObject({ label: 'Stock', kind: 'value', current: large.stock })
        expect(Number(stock!.proposed) - Number(stock!.current)).toBe(delta)
        expect(preview?.currency).toBe('USD')
      }),
    )
  })

  it('a delta that is not a number leaves the stock as it is', async () => {
    const preview = await previewOf(
      viewOf('inventory.adjust', { variantId: large.id, delta: '5' }),
      reads,
    )
    expect(preview?.changes[0]?.proposed).toBe(preview?.changes[0]?.current)
  })

  it('a variant that does not exist answers no changes', async () => {
    expect(
      await previewOf(viewOf('inventory.adjust', { variantId: 'var_gone', delta: 1 }), reads),
    ).toEqual({
      changes: [],
      currency: 'USD',
    })
  })
})

describe('previewOf: order.refund and order.cancel', () => {
  const order = orderOf({ currency: 'EUR', refundedMinor: 500, status: 'processing' })
  const reads = readsOf({ orders: { [order.id]: order } }, 'GBP')

  it('a refund shows what is refunded now and after, in the order’s currency, not the store’s', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 1_000_000 }), async (amountMinor) => {
        const preview = await previewOf(
          viewOf('order.refund', { id: order.id, amountMinor }),
          reads,
        )
        expect(Object.keys(preview!).sort()).toEqual(['changes', 'currency'])
        const [refunded] = preview!.changes
        expect(refunded).toMatchObject({
          label: 'Refunded',
          kind: 'money',
          current: order.refundedMinor,
        })
        expect(Number(refunded!.proposed) - Number(refunded!.current)).toBe(amountMinor)
        expect(preview?.currency).toBe(order.currency)
      }),
    )
  })

  it('a refund with no amount adds nothing to what is refunded', async () => {
    const preview = await previewOf(viewOf('order.refund', { id: order.id }), reads)
    expect(preview?.changes[0]?.proposed).toBe(order.refundedMinor)
  })

  it('a cancel shows the order’s status now beside cancelled', async () => {
    const preview = await previewOf(
      viewOf('order.cancel', { id: order.id, amountMinor: 100 }),
      reads,
    )
    expect(preview).toEqual({
      changes: [{ label: 'Status', kind: 'value', current: 'processing', proposed: 'cancelled' }],
      currency: 'EUR',
    })
  })

  it('an order that does not exist answers no changes, in the store currency', async () => {
    for (const command of ['order.refund', 'order.cancel']) {
      expect(await previewOf(viewOf(command, { id: 'ord_gone', amountMinor: 1 }), reads)).toEqual({
        changes: [],
        currency: 'GBP',
      })
    }
  })
})

describe('storePreviewReads', () => {
  const TX = { tx: true }
  const store = { read: <T>(fn: (tx: unknown) => Promise<T>) => fn(TX) }
  const small = variantOf({ id: 'var_small', name: 'Small', productId: 'prod_tee' })
  const orphan = variantOf({ id: 'var_orphan', productId: 'prod_deleted' })
  const order = orderOf({ id: 'ord_9', orderNumber: '1009' })
  const bags = categoryOf()
  const ada = { id: 'cus_ada', email: 'ada@shop.test', firstName: 'Ada' } as Customer
  const kind = { id: 'rev_kind', productId: tee.id, body: 'Soft.' } as Review
  const stray = { id: 'rev_stray', productId: 'prod_deleted', body: 'Gone.' } as Review

  function readsWith(failure?: Error): PreviewReads {
    const found = (hit: boolean, key: string): Promise<ProductSnapshot> =>
      hit ? Promise.resolve(tee) : Promise.reject(failure ?? new NotFoundError('product', key))
    return storePreviewReads({
      currency: 'JPY',
      product: {
        getById: (id: string) => found(id === tee.id, id),
      } as never,
      repos: {
        product: {
          findById: async (tx: unknown, id: string) => (tx === TX && id === tee.id ? tee : null),
        },
        variant: {
          store,
          findById: async (tx: unknown, id: string) =>
            tx !== TX ? null : ([small, orphan].find((v) => v.id === id) ?? null),
        },
        order: {
          store,
          findById: async (tx: unknown, id: string) =>
            tx === TX && id === order.id ? order : null,
        },
        category: {
          store,
          findById: async (tx: unknown, id: string) => (tx === TX && id === bags.id ? bags : null),
        },
        customer: {
          store,
          findById: async (tx: unknown, id: string) => (tx === TX && id === ada.id ? ada : null),
        },
        review: {
          store,
          findById: async (tx: unknown, id: string) =>
            tx !== TX ? null : ([kind, stray].find((r) => r.id === id) ?? null),
        },
      } as never,
    })
  }

  // A write route reads its product by id alone, so a card found by slug would be approved and then fail.
  it('reads a product by id, and none for its slug or an unknown id', async () => {
    const reads = readsWith()
    expect(reads.currency).toBe('JPY')
    expect((await reads.product(tee.id))?.id).toBe(tee.id)
    expect(await reads.product(tee.slug)).toBeNull()
    expect(await reads.product('nope')).toBeNull()
  })

  it('a failure other than not-found is not read as a missing product', async () => {
    await expect(readsWith(new Error('database down')).product('nope')).rejects.toThrow(
      'database down',
    )
  })

  it('reads a variant with its product’s name, a blank name when the product is gone, and none for an unknown id', async () => {
    const reads = readsWith()
    expect(await reads.variant(small.id)).toEqual({ variant: small, productName: tee.name })
    expect(await reads.variant(orphan.id)).toEqual({ variant: orphan, productName: '' })
    expect(await reads.variant('var_gone')).toBeNull()
  })

  it('AC-13: reads a category by id, and none for an unknown id', async () => {
    const reads = readsWith()
    expect(await reads.category(bags.id)).toEqual(bags)
    expect(await reads.category(bags.slug)).toBeNull()
  })

  it('reads an order by id, and none for its number or an unknown id', async () => {
    const reads = readsWith()
    expect((await reads.order(order.id))?.id).toBe(order.id)
    expect(await reads.order(order.orderNumber)).toBeNull()
    expect(await reads.order('ord_gone')).toBeNull()
  })

  it('reads a customer by id, and none for an unknown id', async () => {
    const reads = readsWith()
    expect(await reads.customer(ada.id)).toEqual(ada)
    expect(await reads.customer(ada.email)).toBeNull()
  })

  it('reads a review with its product’s name and slug, both null when the product is gone, and none for an unknown id', async () => {
    const reads = readsWith()
    expect(await reads.review(kind.id)).toEqual({
      ...kind,
      productName: tee.name,
      productSlug: tee.slug,
    })
    expect(await reads.review(stray.id)).toEqual({
      ...stray,
      productName: null,
      productSlug: null,
    })
    expect(await reads.review('rev_gone')).toBeNull()
  })
})

describe('previewOf: product.update of a tax code', () => {
  const coded = productOf({ taxCode: 'standard' })
  const uncoded = productOf({ id: 'prod_plain', taxCode: null })
  const reads = readsOf({ products: { [coded.id]: coded, [uncoded.id]: uncoded } })
  const rows = async (id: string, args: Record<string, unknown>) =>
    (await previewOf(viewOf('product.update', { id, ...args }), reads))?.changes ?? []

  // Kills: a proposal that changes what a product is taxed as, approved from a preview that does not show it.
  it('AC-4: a proposal whose arguments hold taxCode previews a Tax code row, the product’s code now beside the proposed one; the same arguments without it have no such row and are otherwise the same', async () => {
    const args = { name: 'Tee v2', taxCode: 'reduced', media: [] }
    const { taxCode: _taxCode, ...without } = args
    const withCode = await rows(coded.id, args)

    expect(withCode.filter((c) => c.label === 'Tax code')).toEqual([
      { label: 'Tax code', kind: 'value', current: coded.taxCode, proposed: 'reduced' },
    ])
    expect(await rows(coded.id, without)).toEqual(withCode.filter((c) => c.label !== 'Tax code'))
  })

  // Kills: a clear shown as no change, or a product with no code shown as holding one.
  it('AC-4: a taxCode of null on a coded product previews its code now beside none; a code on a product with none previews none beside it', async () => {
    expect(
      (await rows(coded.id, { taxCode: null })).map((c) => [c.label, c.current, c.proposed]),
    ).toEqual([['Tax code', coded.taxCode, null]])
    expect(
      (await rows(uncoded.id, { taxCode: 'zero' })).map((c) => [c.label, c.current, c.proposed]),
    ).toEqual([['Tax code', null, 'zero']])
  })
})
