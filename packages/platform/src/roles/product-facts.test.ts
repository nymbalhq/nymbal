import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { ProductSnapshot, Variant } from '@nymbalhq/types'
import { claimGuard } from './claims.js'
import { enrichmentRequest, enrichmentSource, hasSource } from './product-facts.js'

// The facts AI copy is written from and checked against. An imported product keeps every WooCommerce attribute with
// its two flags; only one the shop shows (`visible`) or sells by (`variation`) is a fact. A variant without options is
// a fact by the name a merchant typed, not by one an import made up. Whatever is not sent to the model supports no
// claim either.

const AT = '2026-01-02T03:04:05.000Z'

interface Attribute {
  name: string
  options: string[]
  visible?: boolean
  variation?: boolean
}

const PRODUCT = 'Crew Tee'

/** A product with nothing to write from but its attributes, as stored, and its variants. */
function imported(attributes: readonly unknown[], variants: Variant[] = []): ProductSnapshot {
  return {
    id: 'tee',
    slug: 'tee',
    name: PRODUCT,
    description: '',
    shortDescription: '',
    status: 'active',
    type: 'simple',
    seoTitle: '',
    seoDescription: '',
    media: [],
    metadata: { woocommerce: { id: 30, attributes } },
    categoryIds: [],
    variants,
    createdAt: AT,
    updatedAt: AT,
  }
}

/** Attribute names, and values that are each a claim of their own and part of no other value. */
const NAMES = ['Material', 'Lining', 'Trim', 'Finish', 'Care'] as const
const CLAIMS = ['cotton', 'wool', 'linen', 'silk', 'leather', 'cashmere', 'vegan', 'waterproof']

const flag = fc.constantFrom<boolean | undefined>(true, false, undefined)
const attributes: fc.Arbitrary<Attribute[]> = fc
  .record({
    claims: fc.shuffledSubarray(CLAIMS, { minLength: NAMES.length, maxLength: NAMES.length }),
    flags: fc.array(fc.tuple(flag, flag), { minLength: 1, maxLength: NAMES.length }),
  })
  .map(({ claims, flags }) =>
    flags.map(([visible, variation], i) => ({
      name: NAMES[i]!,
      options: [claims[i]!],
      ...(visible !== undefined && { visible }),
      ...(variation !== undefined && { variation }),
    })),
  )

const FLAGS = [true, false, undefined]
/** Each pair of flags on an attribute of its own product. */
const everyPair: Array<[Attribute[]]> = FLAGS.flatMap((visible) =>
  FLAGS.map((variation): [Attribute[]] => [
    [
      {
        name: 'Material',
        options: ['cotton'],
        ...(visible !== undefined && { visible }),
        ...(variation !== undefined && { variation }),
      },
    ],
  ]),
)

describe('AC-1: only an attribute the shop shows or sells by is a fact', () => {
  it('AC-1: property: over any mix of the two flags (true, false, absent), an attribute is in the request, and supports a claim, if and only if one of its flags is true; with none there is nothing to write from', () => {
    fc.assert(
      fc.property(attributes, (attrs) => {
        const source = enrichmentSource(imported(attrs), [])
        const request: string = enrichmentRequest(source)
        const lines = request.split('\n')
        const counted = attrs.filter((a) => a.visible === true || a.variation === true)

        const seen = attrs.map((a) => ({
          name: a.name,
          line: lines.includes(`- ${a.name}: ${a.options[0]}`),
          value: request.includes(a.options[0]!),
          supports: claimGuard(`Made with ${a.options[0]}.`, source).unsupported.length === 0,
        }))

        expect(seen, JSON.stringify(attrs)).toEqual(
          attrs.map((a) => {
            const counts = counted.includes(a)
            return { name: a.name, line: counts, value: counts, supports: counts }
          }),
        )
        expect(hasSource(source), JSON.stringify(attrs)).toBe(counted.length > 0)
      }),
      { numRuns: 200, examples: everyPair },
    )
  })
})

function variant(name: string, options: Variant['options'] = []): Variant {
  return {
    id: 'v',
    productId: 'tee',
    sku: 'SKU',
    name,
    priceMinor: 1000,
    compareAtPriceMinor: null,
    weightGrams: null,
    dimensions: null,
    stock: 5,
    lowStockThreshold: 0,
    options,
    status: 'active',
    createdAt: AT,
    updatedAt: AT,
  }
}

describe('AC-5: a typed variant name is a fact', () => {
  /** A variant, its line in the request (none for a name nobody typed) and the claims its name or option holds. */
  interface Entry {
    variant: Variant
    line: string | null
    claims: string[]
  }
  const typed = (name: string, claims: string[]): Entry => ({
    variant: variant(name),
    line: `- ${name}`,
    claims,
  })
  const madeUp = (name: string, claims: string[] = []): Entry => ({
    variant: variant(name),
    line: null,
    claims,
  })
  const ENTRIES: Entry[] = [
    typed('Waxed leather, 40 cm', ['leather', '40']),
    typed('Merino', ['merino']),
    // Typed names that only look like an import's `Variant <id>`.
    typed('Variant 55 in linen', ['55', 'linen']),
    typed('Silk variant 66', ['silk', '66']),
    madeUp(''),
    madeUp('   '),
    madeUp(PRODUCT),
    madeUp('Variant 4471', ['4471']),
    madeUp('Variant 9', ['9']),
    {
      variant: variant('Red', [{ name: 'Trim', value: 'Cashmere' }]),
      line: '- Red (Trim: Cashmere)',
      claims: ['cashmere'],
    },
  ]

  it('AC-5: property: over any mix of variants, one without options is a line "- <name>" and supports its claims unless its name is blank, the product’s own or "Variant <digits>"; a variant name alone is still nothing to write from', () => {
    fc.assert(
      fc.property(fc.shuffledSubarray(ENTRIES), (entries) => {
        const source = enrichmentSource(
          imported(
            [],
            entries.map((e) => e.variant),
          ),
          [],
        )
        const sent = entries.filter((e) => e.line !== null)
        const label = JSON.stringify(entries.map((e) => e.variant.name))

        expect(enrichmentRequest(source).split('\n'), label).toEqual([
          `Name: ${PRODUCT}`,
          ...(sent.length === 0 ? [] : ['Variants:', ...sent.map((e) => e.line)]),
        ])
        const claims = ENTRIES.flatMap((e) => e.claims)
        const supported = sent.flatMap((e) => e.claims)
        expect(claimGuard(claims.join(', '), source).unsupported, label).toEqual(
          claims.filter((claim) => !supported.includes(claim)),
        )
        expect(hasSource(source), label).toBe(entries.some((e) => e.variant.options.length > 0))
      }),
      // Each entry alone, whatever the seed.
      { numRuns: 200, examples: ENTRIES.map((e): [Entry[]] => [[e]]) },
    )
  })

  it('AC-5: an attributes entry that is null or a string is passed over, wherever it stands, and the entries beside it still count', () => {
    const good: Attribute[] = [
      { name: 'Material', options: ['Cotton'], visible: true, variation: false },
      { name: 'Lining', options: ['Linen'], visible: false, variation: true },
    ]
    for (const bad of [null, 'Trim: Silk']) {
      for (let at = 0; at <= good.length; at += 1) {
        const source = enrichmentSource(imported(good.toSpliced(at, 0, bad as never)), [])

        const label = `${JSON.stringify(bad)} at ${at}`
        expect(enrichmentRequest(source), label).toBe(
          enrichmentRequest(enrichmentSource(imported(good), [])),
        )
        expect(claimGuard('Cotton, linen and silk.', source).unsupported, label).toEqual(['silk'])
      }
      expect(hasSource(enrichmentSource(imported([bad]), [])), JSON.stringify(bad)).toBe(false)
    }
  })
})
