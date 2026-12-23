import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { ProductSnapshot } from '@nymbalhq/types'
import { claimGuard } from './claims.js'
import { enrichmentRequest, enrichmentSource, hasSource } from './product-facts.js'

// The facts AI copy is written from and checked against. An imported product keeps every WooCommerce attribute with
// its two flags; only one the shop shows (`visible`) or sells by (`variation`) is a fact. Whatever is not sent to the
// model supports no claim either.

const AT = '2026-01-02T03:04:05.000Z'

interface Attribute {
  name: string
  options: string[]
  visible?: boolean
  variation?: boolean
}

/** An imported product with nothing to write from but its attributes. */
function imported(attributes: Attribute[]): ProductSnapshot {
  return {
    id: 'tee',
    slug: 'tee',
    name: 'Crew Tee',
    description: '',
    shortDescription: '',
    status: 'active',
    type: 'simple',
    seoTitle: '',
    seoDescription: '',
    media: [],
    metadata: { woocommerce: { id: 30, attributes } },
    categoryIds: [],
    variants: [],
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
