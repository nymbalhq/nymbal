import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { Category } from '@nymbalhq/types'
import { GUIDE_WORDS, cp, goodGuide, guideBlocks, guideOf } from '../tests/category-copy.js'
import type { ContentSource } from './claims.js'
import {
  GUIDE_MAX,
  GUIDE_MIN,
  SEO_DESCRIPTION_MAX,
  SEO_DESCRIPTION_MIN,
  SEO_TITLE_MAX,
  categoryNeedsReview,
  checkGuide,
  checkSeoCopy,
} from './seo-rules.js'

// The rules a model's buying guide must meet before it can wait in the Inbox, and which of a category's stored fields
// need the model at all. No oracle: a guide is generated to meet every rule, then broken in one way, and the checker
// must name that rule alone. Lengths are Unicode code points after trim. Paragraphs are counted as the storefronts'
// category page splits them: on blank lines, whatever the line ending, never on a single line break.

const FIELDS = ['seoTitle', 'seoDescription', 'guide'] as const

const sourceOf = (name: string, description = 'Bags for every day.'): ContentSource => ({
  name,
  description,
  shortDescription: '',
  variants: [],
  metadata: {},
})

const rulesOf = (source: ContentSource, guide: string, currency = 'GBP'): string[] => {
  const findings: ReadonlyArray<{ field: string; rule: string }> = checkGuide(
    source,
    guide,
    currency,
  )
  return [...new Set(findings.map((f) => `${f.field}:${f.rule}`))]
}

/** A category name of capitalised words, at most 120 characters, and what a guide or title must hold of it. */
const nameArb = fc
  .array(fc.stringMatching(/^Q[a-z]{3,11}$/), { minLength: 1, maxLength: 10 })
  .map((words) => {
    const name = words.join(' ')
    return { name, held: cp(name) <= SEO_TITLE_MAX ? name : words.slice(0, 3).join(' ') }
  })

const BLANK_LINES = ['\n\n', '\r\n\r\n', '\n   \n', '\r\n  \r\n', '\n\n\n'] as const

interface Guide {
  name: string
  source: ContentSource
  currency: string
  blocks: string[]
  separator: string
}

/** Paragraphs meeting every rule, well inside both length bounds, holding the name in either case. */
const guideArb: fc.Arbitrary<Guide> = fc
  .record({
    named: nameArb,
    lower: fc.boolean(),
    words: fc.shuffledSubarray([...GUIDE_WORDS], {
      minLength: GUIDE_WORDS.length,
      maxLength: GUIDE_WORDS.length,
    }),
    paragraphs: fc.integer({ min: 2, max: 8 }),
    length: fc.integer({ min: 500, max: 2000 }),
    separator: fc.constantFrom(...BLANK_LINES),
    softBreak: fc.constantFrom('\n', '\r\n', ' '),
    currency: fc.constantFrom('GBP', 'EUR', 'USD', 'JPY', 'SEK'),
  })
  .map(({ named, lower, words, paragraphs, length, separator, softBreak, currency }) => {
    const held = lower ? named.held.toLowerCase() : named.held
    const blocks = guideBlocks(held, paragraphs, length, words).map((block, i) =>
      // A single line break inside a paragraph, past the name in the first.
      i === 0 ? block.replace(/ (?=\S+$)/, softBreak) : block.replace(' ', softBreak),
    )
    return { name: named.name, source: sourceOf(named.name), currency, blocks, separator }
  })

/** `text` added to one of the paragraphs, between two of its words' ends. */
const withText = (g: Guide, at: number, text: string): string =>
  g.blocks.map((b, i) => (i === at % g.blocks.length ? `${b} ${text} too` : b)).join(g.separator)

const PRICES = (currency: string) => [
  '$25',
  '£ 9.99',
  '¥2500',
  '25€',
  `25 ${currency}`,
  `${currency} 25`,
]

/** Each way to break one rule by adding text, and the rule it breaks. */
const ADDITIONS: ReadonlyArray<{ rule: string; texts: (currency: string) => string[] }> = [
  { rule: 'markup', texts: () => ['<b>roomy', 'roomy >'] },
  { rule: 'emoji', texts: () => ['🎒'] },
  { rule: 'filler', texts: () => ['look no further', 'a must-have', 'second to none'] },
  { rule: 'all_caps', texts: () => ['SLEEVE'] },
  {
    rule: 'link',
    texts: () => [
      'http://shop.example/bags',
      'https://shop.example/bags',
      'www.shop.example',
      'rival-shop.example/bags',
      'Rival.Example',
      'sales@rival-shop.example',
    ],
  },
  { rule: 'price', texts: PRICES },
]

describe('AC-2: checkGuide, the buying guide’s rules', () => {
  it('AC-2: property: a guide of 2 to 8 paragraphs holding the name, for any source and currency, gives no finding, whatever blank line separates them, with single line breaks inside them and words used many times', () => {
    fc.assert(
      fc.property(guideArb, (g) => {
        const guide = g.blocks.join(g.separator)
        expect(cp(guide)).toBeGreaterThanOrEqual(GUIDE_MIN)
        expect(checkGuide(g.source, guide, g.currency)).toEqual([])
      }),
      { numRuns: 300 },
    )
  })

  it('AC-2: property: the same guide with markup, an emoji, a stock phrase, an all-caps word the source lacks, a link in any form or a price in any form gives that rule alone', () => {
    fc.assert(
      fc.property(guideArb, fc.constantFrom(...ADDITIONS), fc.nat(), fc.nat(), (g, add, at, i) => {
        const texts = add.texts(g.currency)
        const text = texts[i % texts.length]!
        expect(rulesOf(g.source, withText(g, at, text), g.currency), text).toEqual([
          `guide:${add.rule}`,
        ])
      }),
      { numRuns: 500 },
    )
  })

  it('AC-2: property: a guide that never names the category gives missing_name alone', () => {
    fc.assert(
      fc.property(guideArb, fc.stringMatching(/^X[a-z]{4,9}$/), (g, other) => {
        expect(rulesOf(sourceOf(other), g.blocks.join(g.separator), g.currency)).toEqual([
          'guide:missing_name',
        ])
      }),
    )
  })

  it('AC-2: 400 and 2400 code points pass and 399 and 2401 do not, counted after trim and not in UTF-16 units', () => {
    const name = 'Qalder 𠀋𠀋𠀋'
    const at = (length: number) => {
      const guide = guideOf(name, 3, length)
      expect(cp(guide)).toBe(length)
      expect(guide.length).toBeGreaterThan(length)
      return rulesOf(sourceOf(name), `\n\n  ${guide} \r\n\r\n`)
    }

    expect([GUIDE_MIN, GUIDE_MAX]).toEqual([400, 2400])
    expect([at(399), at(400), at(2400), at(2401)]).toEqual([
      ['guide:too_short'],
      [],
      [],
      ['guide:too_long'],
    ])
  })

  it('AC-2: 2 and 8 paragraphs pass and 1 and 9 do not; blocks a single line break apart are one paragraph, those a \\r\\n\\r\\n or a line of spaces apart are two', () => {
    const joined = (paragraphs: number, separator: string) =>
      rulesOf(sourceOf('Qalder'), guideBlocks('Qalder', paragraphs, 700).join(separator))

    expect([1, 2, 8, 9].map((n) => joined(n, '\n\n'))).toEqual([
      ['guide:paragraphs'],
      [],
      [],
      ['guide:paragraphs'],
    ])
    expect(['\n', '\r\n'].map((line) => joined(5, line))).toEqual([
      ['guide:paragraphs'],
      ['guide:paragraphs'],
    ])
    for (const separator of BLANK_LINES) {
      expect([joined(2, separator), joined(9, separator)], JSON.stringify(separator)).toEqual([
        [],
        ['guide:paragraphs'],
      ])
    }
  })

  it('AC-2: an all-caps word the source holds in caps passes, and a capacity is not a price', () => {
    const withAdded = (text: string, description?: string) =>
      rulesOf(sourceOf('Qalder', description), `${guideOf('Qalder', 3, 600)} ${text}`)

    expect([
      withAdded('Some have an RFID sleeve.', 'Bags, some with an RFID sleeve.'),
      withAdded('Some have an RFID sleeve.'),
      withAdded('The largest holds 25 litres.'),
      withAdded('The largest is 25 GBP.'),
    ]).toEqual([[], ['guide:all_caps'], [], ['guide:price']])
  })

  it('a domain or email address the source states is no link of its guide; the same source supports no other', () => {
    const source = 'Bags by Made.com, help at care@qalder.example.'
    const withAdded = (text: string) =>
      rulesOf(sourceOf('Qalder', source), `${guideOf('Qalder', 3, 600)} ${text}`)

    expect(
      ['Sold by made.com.', 'Ask care@qalder.example.', 'Sold by unmade.com.'].map(withAdded),
    ).toEqual([[], [], ['guide:link']])
  })

  it('AC-2: a price in the category’s own name is no price of its guide, and another price beside it still is', () => {
    const name = 'Gifts under £25'
    const guide = goodGuide(name)

    expect(guide).toContain(name)
    expect([
      rulesOf(sourceOf(name), guide),
      rulesOf(sourceOf(name), guide.replace(name, name.toLowerCase())),
      rulesOf(sourceOf(name), `${guide} Most cost £30.`),
      rulesOf(sourceOf(name), `${guide} Most cost 30 GBP.`),
    ]).toEqual([[], [], ['guide:price'], ['guide:price']])
  })
})

const categoryOf = (over: Partial<Category>): Category => ({
  id: 'cat-1',
  parentId: null,
  name: 'Qalder Bags',
  slug: 'qalder-bags',
  description: '',
  seoTitle: 'Qalder Bags for daily use',
  seoDescription: guideOf('Qalder Bags', 1, 110),
  guide: guideOf('Qalder Bags', 3, 600),
  position: 0,
  createdAt: '2026-01-02T03:04:05.000Z',
  ...over,
})

describe('AC-3: categoryNeedsReview, the fields the model is asked for', () => {
  it('AC-3: property: for any category name up to 120 characters, copy the checks pass needs no review, a name too long for a title included', () => {
    const copyArb = nameArb
      .filter(({ name, held }) => cp(name) <= 120 && cp(held) <= SEO_TITLE_MAX)
      .chain(({ name, held }) =>
        fc.record({
          name: fc.constant(name),
          seoTitle: fc.constantFrom(held, held.toLowerCase(), `${held} `),
          seoDescription: fc
            .integer({ min: SEO_DESCRIPTION_MIN, max: SEO_DESCRIPTION_MAX })
            .map((length) => guideOf('Bags', 1, length)),
          guide: fc
            .record({
              paragraphs: fc.integer({ min: 2, max: 8 }),
              length: fc.integer({ min: 400, max: 2400 }),
            })
            .map(({ paragraphs, length }) => guideOf(held, paragraphs, length)),
        }),
      )
    let long = 0
    fc.assert(
      fc.property(copyArb, ({ name, ...copy }) => {
        const source = sourceOf(name)
        fc.pre(checkSeoCopy(source, copy).length === 0)
        fc.pre(checkGuide(source, copy.guide, 'GBP').length === 0)
        if (cp(name) > SEO_TITLE_MAX) long += 1
        expect(categoryNeedsReview(categoryOf({ name, ...copy }), FIELDS)).toEqual([])
      }),
      { numRuns: 300 },
    )
    expect(long).toBeGreaterThanOrEqual(20)
  })

  it('AC-3: exactly the failing field is named: any one of them blank, a title of 61 characters or without the name, a description of 69 or 156', () => {
    const cases: Array<[Partial<Category>, string[]]> = [
      [{}, []],
      [{ seoTitle: '' }, ['seoTitle']],
      [{ seoTitle: guideOf('Qalder Bags', 1, 60) }, []],
      [{ seoTitle: guideOf('Qalder Bags', 1, 61) }, ['seoTitle']],
      [{ seoTitle: 'Roomy and sturdy for daily use' }, ['seoTitle']],
      [{ seoDescription: ' \n ' }, ['seoDescription']],
      [{ seoDescription: guideOf('Bags', 1, 69) }, ['seoDescription']],
      [{ seoDescription: guideOf('Bags', 1, 70) }, []],
      [{ seoDescription: guideOf('Bags', 1, 155) }, []],
      [{ seoDescription: guideOf('Bags', 1, 156) }, ['seoDescription']],
      [{ guide: '' }, ['guide']],
      [{ guide: ' \r\n\r\n ' }, ['guide']],
    ]
    expect(cases.map(([over]) => categoryNeedsReview(categoryOf(over), FIELDS))).toEqual(
      cases.map(([, failing]) => failing),
    )
  })

  it('AC-3: property: a guide the merchant wrote never needs review, whatever its length or shape: 1, 399, 2401 and 5000 characters, one paragraph, no name, a price', () => {
    const written = [
      'x',
      guideOf('Bags', 1, 399),
      guideOf('Bags', 3, 2401),
      guideOf('Bags', 12, 5000),
      'From £25, see www.shop.example',
    ]
    expect(written.map((guide) => categoryNeedsReview(categoryOf({ guide }), FIELDS))).toEqual(
      written.map(() => []),
    )
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 500 }).filter((s) => s.trim() !== ''),
        (guide) => {
          expect(categoryNeedsReview(categoryOf({ guide }), FIELDS)).toEqual([])
        },
      ),
    )
  })

  it('AC-3: property: only the given fields are read, and of a blank category every one of them fails', () => {
    const blank = categoryOf({ seoTitle: '', seoDescription: '', guide: '' })
    fc.assert(
      fc.property(fc.subarray([...FIELDS]), (fields) => {
        expect(categoryNeedsReview(blank, fields)).toEqual(fields)
        expect(categoryNeedsReview(categoryOf({}), fields)).toEqual([])
      }),
    )
  })
})
