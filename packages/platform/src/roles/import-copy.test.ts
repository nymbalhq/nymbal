import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { ProductSnapshot } from '@nymbalhq/types'
import { importCopyKeyOf } from './import-copy.js'

// The key an import's proposal is kept under names the text the copy was written to replace: two readings of one
// product share it exactly when a shopper would read the same name and the same four texts.

const TEXTS = ['name', 'description', 'shortDescription', 'seoTitle', 'seoDescription'] as const
type Texts = Record<(typeof TEXTS)[number], string>

const AT = '2026-01-02T03:04:05.000Z'

function product(texts: Texts, over: Partial<ProductSnapshot> = {}): ProductSnapshot {
  return {
    id: '0190b1f2-7c3a-7def-8a11-5d2f0c9e4b17',
    slug: 'desk-lamp',
    ...texts,
    status: 'active',
    type: 'simple',
    media: [],
    metadata: {},
    categoryIds: [],
    variants: [],
    createdAt: AT,
    updatedAt: AT,
    ...over,
  }
}

/** Short texts over the characters a join or an escape could confuse, so that near misses are common. */
const text = fc
  .array(fc.constantFrom('a', 'b', ' ', '\n', '|', ',', '.', '"', '\\', '\u0000', 'é'), {
    maxLength: 4,
  })
  .map((chars) => chars.join(''))

const texts: fc.Arbitrary<Texts> = fc.record({
  name: text,
  description: text,
  shortDescription: text,
  seoTitle: text,
  seoDescription: text,
})

/** `before` with `n` characters moved from the end of one text to the start of the next. */
function moved(before: Texts, at: number, n: number): Texts {
  const from = TEXTS[at]!
  const to = TEXTS[at + 1]!
  const cut = Math.max(0, before[from].length - n)
  return {
    ...before,
    [from]: before[from].slice(0, cut),
    [to]: before[from].slice(cut) + before[to],
  }
}

/** Two readings of a product: the same texts, one changed, some text moved to the next field, two swapped, or any. */
const readings: fc.Arbitrary<[Texts, Texts]> = texts.chain((before) =>
  fc
    .oneof(
      fc.constant({ ...before }),
      fc.tuple(fc.constantFrom(...TEXTS), text).map(([f, t]) => ({ ...before, [f]: t })),
      fc
        .tuple(fc.integer({ min: 0, max: TEXTS.length - 2 }), fc.integer({ min: 1, max: 4 }))
        .map(([at, n]) => moved(before, at, n)),
      fc
        .tuple(fc.constantFrom(...TEXTS), fc.constantFrom(...TEXTS))
        .map(([a, b]) => ({ ...before, [a]: before[b], [b]: before[a] })),
      texts,
    )
    .map((after): [Texts, Texts] => [before, after]),
)

/** Everything of a product that is none of the five texts. */
const rest: fc.Arbitrary<Partial<ProductSnapshot>> = fc.record({
  slug: fc.constantFrom('desk-lamp', 'lamp'),
  status: fc.constantFrom('draft', 'active', 'archived'),
  categoryIds: fc.subarray(['c-1', 'c-2']),
  metadata: fc.constantFrom({}, { woocommerce: { id: 7, enriched: true } }),
  media: fc.constantFrom([], [{ id: 'm', url: '/a.jpg', altText: 'a', position: 0 }]),
  updatedAt: fc.constantFrom(AT, '2026-05-06T07:08:09.000Z'),
  variants: fc.integer({ min: 0, max: 5000 }).map((n) => [
    {
      id: 'v',
      productId: 'p',
      sku: 'LAMP',
      name: 'Default',
      priceMinor: n,
      compareAtPriceMinor: null,
      weightGrams: null,
      dimensions: null,
      stock: n % 7,
      lowStockThreshold: 0,
      options: [],
      status: 'active' as const,
      createdAt: AT,
      updatedAt: AT,
    },
  ]),
}) as fc.Arbitrary<Partial<ProductSnapshot>>

describe('AC-2: the key names the text the copy replaces', () => {
  it('AC-2: property: two readings of one product share a key exactly when their name and four texts are equal, whatever their price, stock, status, categories, images, metadata and dates; text moved from one field to the next changes it', () => {
    const seen = { equal: 0, different: 0 }
    fc.assert(
      fc.property(readings, rest, rest, ([before, after], restA, restB) => {
        const same = TEXTS.every((f) => before[f] === after[f])
        const a = importCopyKeyOf(product(before, restA))
        const b = importCopyKeyOf(product(after, restB))

        expect(a === b, JSON.stringify({ before, after })).toBe(same)
        seen[same ? 'equal' : 'different'] += 1
      }),
      { numRuns: 1000 },
    )
    // Both halves of "exactly when" were drawn.
    expect(Math.min(seen.equal, seen.different)).toBeGreaterThan(50)
  })

  it('AC-2: property: the key is import.<product id>.<hash>, valid as an idempotency key; two products with the same texts have two keys', () => {
    fc.assert(
      fc.property(texts, fc.uuid(), fc.uuid(), (t, idA, idB) => {
        fc.pre(idA !== idB)
        const a = importCopyKeyOf(product(t, { id: idA }))
        const b = importCopyKeyOf(product(t, { id: idB }))

        expect(a.slice(0, `import.${idA}.`.length)).toBe(`import.${idA}.`)
        expect(a).toMatch(/^[A-Za-z0-9._:-]{1,128}$/)
        expect(a).not.toBe(b)
      }),
      { numRuns: 100 },
    )
  })
})
