import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { Category, ProductSnapshot, Variant } from '@nymbalhq/types'
import type { InsightDraft } from '../night-shift/jobs.js'
import { CLAIM_TERMS, claimGuard, sourceText } from './claims.js'
import type { ContentRunReport } from './content.js'
import { categoryDrafts, categorySourceOf } from './category-content.js'

// Two pure parts of the content role's category review: the source a category's copy is written from and checked
// against (its own text and what the shop shows of its products, cut to what is sent), and the insight drafts a
// review's report gives the morning brief.

const AT = '2026-01-02T03:04:05.000Z'

const categoryOf = (over: Partial<Category> = {}): Category => ({
  id: 'cat-1',
  parentId: null,
  name: 'Day Bags',
  slug: 'day-bags',
  description: 'Bags for the week.',
  seoTitle: '',
  seoDescription: '',
  guide: '',
  position: 0,
  createdAt: AT,
  ...over,
})

const variantOf = (name: string, options: Variant['options'] = []): Variant => ({
  id: `var-${name}`,
  productId: 'bag',
  sku: 'BAG-1',
  name,
  priceMinor: 2500,
  compareAtPriceMinor: null,
  weightGrams: null,
  dimensions: null,
  stock: 5,
  lowStockThreshold: 0,
  options,
  status: 'active',
  createdAt: AT,
  updatedAt: AT,
})

const productOf = (over: Partial<ProductSnapshot> = {}): ProductSnapshot => ({
  id: 'bag',
  slug: 'bag',
  name: 'Alder Tote',
  description: 'A roomy tote.',
  shortDescription: '',
  status: 'active',
  type: 'simple',
  seoTitle: '',
  seoDescription: '',
  media: [],
  metadata: {},
  categoryIds: ['cat-1'],
  variants: [],
  createdAt: AT,
  updatedAt: AT,
  ...over,
})

const attribute = (value: string, visible: boolean) => ({
  woocommerce: { attributes: [{ name: 'Detail', options: [value], visible, variation: false }] },
})

/** What `text` claims that a source of `category` and `products` does not state. */
const unsupported = (text: string, products: ProductSnapshot[], category = categoryOf()) =>
  claimGuard(text, categorySourceOf(category, products)).unsupported

type Place = (fact: string) => { category?: Category; product?: ProductSnapshot }

/** Where a fact may stand, and whether it then supports the copy. */
const PLACES: Record<string, { supports: boolean; at: Place }> = {
  'the category’s name': {
    supports: true,
    at: (f) => ({ category: categoryOf({ name: `Bags in ${f}` }) }),
  },
  'the category’s description': {
    supports: true,
    at: (f) => ({ category: categoryOf({ description: `<p>Bags in ${f}</p>` }) }),
  },
  'a product’s name': { supports: true, at: (f) => ({ product: productOf({ name: `Bag ${f}` }) }) },
  'a product’s description': {
    supports: true,
    at: (f) => ({ product: productOf({ description: `<p>A bag, <b>${f}</b> all round.</p>` }) }),
  },
  'a product’s short description': {
    supports: true,
    at: (f) => ({ product: productOf({ shortDescription: `A bag, ${f} all round.` }) }),
  },
  'an option’s value': {
    supports: true,
    at: (f) => ({
      product: productOf({ variants: [variantOf('One', [{ name: 'Body', value: f }])] }),
    }),
  },
  'a typed variant name': {
    supports: true,
    at: (f) => ({ product: productOf({ variants: [variantOf(`Bag ${f}`)] }) }),
  },
  'a shown attribute': {
    supports: true,
    at: (f) => ({ product: productOf({ metadata: attribute(f, true) }) }),
  },
  'a hidden attribute': {
    supports: false,
    at: (f) => ({ product: productOf({ metadata: attribute(f, false) }) }),
  },
  'a custom field': {
    supports: false,
    at: (f) => ({
      product: productOf({ metadata: { woocommerce: { attributes: [], meta: { detail: f } } } }),
    }),
  },
  'a top-level metadata key': {
    supports: false,
    at: (f) => ({ product: productOf({ metadata: { detail: f } }) }),
  },
  'an option’s name': {
    supports: false,
    at: (f) => ({
      product: productOf({ variants: [variantOf('One', [{ name: f, value: 'Yes' }])] }),
    }),
  },
  'a description, past what is sent': {
    supports: false,
    at: (f) => ({
      product: productOf({ description: `${'A roomy tote. '.repeat(25)}It is ${f}.` }),
    }),
  },
  'the category’s current copy': {
    supports: false,
    at: (f) => ({
      category: categoryOf({ seoTitle: `Bags ${f}`, seoDescription: f, guide: `Bags in ${f}.` }),
    }),
  },
}

/** Claim words and numbers, each one term to the guard. */
const factArb = fc.oneof(
  fc.constantFrom(...CLAIM_TERMS),
  fc.integer({ min: 20, max: 9999 }).map(String),
  fc.integer({ min: 20, max: 999 }).map((n) => `${n}cm`),
)

describe('AC-4: categorySourceOf, what supports a claim about a category', () => {
  it.each(Object.entries(PLACES))(
    'AC-4: property: a claim word or number held only in %s supports the copy exactly when the model is sent it as a fact',
    (_place, { supports, at }) => {
      fc.assert(
        fc.property(factArb, (fact) => {
          const { category, product } = at(fact)
          expect(unsupported(`Bags, ${fact}, for you`, [product ?? productOf()], category)).toEqual(
            supports ? [] : [fact],
          )
        }),
        { numRuns: 60 },
      )
    },
  )

  it('AC-4: a short description and a description are cut together at 300 characters: after 100 of the first, a word in the second’s first 150 counts and one past its first 200 does not', () => {
    const short = 'A roomy tote. '.repeat(8).slice(0, 99).trimEnd().padEnd(100, '.')
    const early = `${'x '.repeat(60)}linen `
    const description = `${early}${'x '.repeat(40)}silk and more`
    const product = productOf({ shortDescription: short, description })

    expect([short.length, description.indexOf('linen') < 150]).toEqual([100, true])
    expect(description.indexOf('silk')).toBeGreaterThan(200)
    expect(description.indexOf('silk')).toBeLessThan(300)
    expect(unsupported('Bags in linen and silk', [product])).toEqual(['silk'])
    expect(
      unsupported('Bags in linen and silk', [productOf({ ...product, shortDescription: '' })]),
    ).toEqual([])
  })

  it('AC-4: property: wherever the cut falls, a word or number it would split supports nothing, and the words before it still count', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 280, max: 299 }),
        fc.integer({ min: 0, max: 150 }),
        fc.constantFrom(
          { whole: 'cottonwood', part: 'cotton' },
          { whole: '45000', part: '450' },
          { whole: '4500', part: '45' },
        ),
        (before, short, { whole, part }) => {
          // `whole` starts `before` characters into the two texts, one separator between them allowed for.
          const head = 'linen '.concat('x'.repeat(short)).slice(0, short)
          const lead = before - short
          const description = `silk ${'xy '.repeat(200)}`.slice(0, lead - 1).concat(' ')
          const product = productOf({
            shortDescription: head,
            description: `${description}${whole} trees`,
          })
          expect(unsupported(`Bags in silk, ${part}`, [product])).toEqual([part])
        },
      ),
      { numRuns: 400 },
    )
  })

  it('AC-4: a description of 400 characters with no space keeps its first 300', () => {
    const characters = Array.from({ length: 400 }, (_, i) => String.fromCodePoint(0x4e00 + i))
    const text = sourceText(
      categorySourceOf(categoryOf(), [productOf({ description: characters.join('') })]),
    )

    expect(characters.filter((c) => text.includes(c))).toEqual(characters.slice(0, 300))
  })

  it('AC-4: the cut goes back to a space only within the last 40 of the 300, and never to the one joining the two descriptions', () => {
    const run = (length: number, from: number) =>
      Array.from({ length }, (_, i) => String.fromCodePoint(from + i))
    const sent = (product: ProductSnapshot) => sourceText(categorySourceOf(categoryOf(), [product]))
    const short = run(80, 0x3041)
    const long = run(400, 0x4e00)

    const joined = sent(productOf({ shortDescription: short.join(''), description: long.join('') }))
    expect([
      short.every((c) => joined.includes(c)),
      long.filter((c) => joined.includes(c)),
    ]).toEqual([true, long.slice(0, 219)])
    const early = sent(productOf({ description: `Wren ${long.join('')}` }))
    expect([early.includes('wren'), long.filter((c) => early.includes(c))]).toEqual([
      true,
      long.slice(0, 295),
    ])
  })

  it('AC-4: the two descriptions stay apart: a phrase that only their join would make supports nothing', () => {
    const product = productOf({ shortDescription: 'Sugar free', description: 'Shipping crates.' })

    expect(unsupported('Bags with free shipping', [product])).toEqual(['free shipping'])
    expect(
      unsupported('Bags with free shipping', [productOf({ description: 'With free shipping.' })]),
    ).toEqual([])
  })
})

const REASONS = ['validation', 'unsupported_claim', 'unparsed', 'field_not_allowed'] as const

type Row = { categoryId: string; proposalId: string }
/** A review's report: a run's, with a category for its product. */
interface Report extends Omit<ContentRunReport, 'proposed' | 'skipped' | 'withheld'> {
  proposed: Array<Row & { fields: string[] }>
  skipped: Row[]
  withheld: Array<Row & { reason: (typeof REASONS)[number]; detail: string[] }>
}

const draftsOf = (report: Report, spent?: number): InsightDraft[] => categoryDrafts(report, spent)

/** A review's report: ids, outcomes and a detail of distinctive tokens no summary would print by chance. */
const reportArb: fc.Arbitrary<Report> = fc
  .record({
    ids: fc.uniqueArray(fc.uuid(), { maxLength: 20 }),
    outcomes: fc.array(fc.constantFrom('proposed', 'skipped', ...REASONS), {
      minLength: 20,
      maxLength: 20,
    }),
    details: fc.array(fc.stringMatching(/^zq[a-f0-9]{6}$/), { minLength: 20, maxLength: 20 }),
    stopped: fc.constantFrom(null, 'token_cap' as const, 'provider_failed' as const),
    usage: fc.record({
      inputTokens: fc.nat({ max: 200_000 }),
      outputTokens: fc.nat({ max: 50_000 }),
      cacheReadTokens: fc.nat({ max: 1000 }),
      cacheWriteTokens: fc.nat({ max: 1000 }),
    }),
    candidates: fc.nat({ max: 100 }),
    alreadyAsked: fc.nat({ max: 100 }),
  })
  .map(({ ids, outcomes, details, ...rest }) => {
    const report: Report = {
      ...rest,
      asked: ids,
      proposed: [],
      skipped: [],
      withheld: [],
      models: ['model-under-test'],
    }
    ids.forEach((categoryId, i) => {
      const outcome = outcomes[i]!
      const row = { categoryId, proposalId: `prop-${categoryId}` }
      if (outcome === 'proposed') report.proposed.push({ ...row, fields: ['guide'] })
      else if (outcome === 'skipped') report.skipped.push(row)
      else report.withheld.push({ ...row, reason: outcome, detail: [details[i]!] })
    })
    return report
  })

const countOf = (report: Report, reason: (typeof REASONS)[number]) =>
  report.withheld.filter((w) => w.reason === reason).length

describe('AC-12: categoryDrafts, the category review’s insights', () => {
  it('AC-12: property: a categories draft exactly when something was withheld or the cap stopped the review, a categories-provider warning exactly when the provider failed, and none for a clean review', () => {
    fc.assert(
      fc.property(reportArb, (report) => {
        const expected = [
          ...(report.withheld.length > 0 || report.stopped === 'token_cap'
            ? [['categories', 'info']]
            : []),
          ...(report.stopped === 'provider_failed' ? [['categories-provider', 'warning']] : []),
        ]
        expect(
          draftsOf(report)
            .map((d) => [d.subject, d.severity])
            .sort(),
        ).toEqual(expected)
      }),
      { numRuns: 300 },
    )
  })

  it('AC-12: property: the facts are the report’s counts, tokens being the review’s and those already spent that night; every number in a summary is one of them, and no id, detail or model reaches a draft', () => {
    fc.assert(
      fc.property(reportArb, fc.option(fc.nat({ max: 90_000 }), { nil: undefined }), (r, spent) => {
        const counts = {
          asked: r.asked.length,
          proposed: r.proposed.length,
          withheld: r.withheld.length,
          tokens: r.usage.inputTokens + r.usage.outputTokens + (spent ?? 0),
        }
        for (const { subject, summary, facts } of draftsOf(r, spent)) {
          const provider = subject === 'categories-provider'
          expect(facts).toEqual(
            provider
              ? counts
              : {
                  ...counts,
                  skipped: r.skipped.length,
                  withheldValidation: countOf(r, 'validation'),
                  withheldUnsupportedClaim: countOf(r, 'unsupported_claim'),
                  withheldUnparsed: countOf(r, 'unparsed'),
                  withheldFieldNotAllowed: countOf(r, 'field_not_allowed'),
                  stopped: r.stopped === 'token_cap' ? 'token_cap' : null,
                },
          )
          const start = provider
            ? `Category review stopped: the AI provider failed after ${counts.asked} categories; ${counts.proposed} proposals waiting`
            : `Category review: ${counts.proposed} proposals waiting, ${counts.withheld} withheld (`
          expect(summary.slice(0, start.length)).toBe(start)
          expect(summary.includes(`after ${counts.tokens} tokens`)).toBe(
            !provider && r.stopped === 'token_cap',
          )
          const carried = Object.values(facts).map(String)
          expect((summary.match(/\d+/g) ?? []).filter((n) => !carried.includes(n))).toEqual([])
          const printed = [summary, ...carried].join('\n')
          const own = [...r.asked, ...r.withheld.flatMap((w) => w.detail), ...r.models]
          expect(own.filter((text) => printed.includes(text))).toEqual([])
        }
      }),
      { numRuns: 300 },
    )
  })
})
