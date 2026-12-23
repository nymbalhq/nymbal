import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { ProductSnapshot } from '@nymbalhq/types'
import { CLAIM_TERMS, claimGuard, type ContentSource } from './claims.js'
import { enhanceSource, enhanceSystem, enhanceWarnings } from './enhance.js'
import {
  FILLER_PHRASES,
  SEO_DESCRIPTION_MAX,
  SEO_DESCRIPTION_MIN,
  SEO_TITLE_MAX,
  checkSeoCopy,
  type SeoFinding,
} from './seo-rules.js'

// Enhance with AI, apart from its route: the facts are the product as the merchant would save it now (what the form
// holds over what is stored), the instruction states every rule the answer is checked by, and each problem the check
// finds is one sentence for the merchant.

const FIELDS = ['description', 'alt', 'title', 'seoDescription'] as const
type Field = (typeof FIELDS)[number]

const AT = '2026-01-02T03:04:05.000Z'

const TEXTS = ['name', 'description', 'shortDescription'] as const
type Texts = Record<(typeof TEXTS)[number], string>

function product(texts: Texts): ProductSnapshot {
  return {
    id: 'bag',
    slug: 'bag',
    ...texts,
    status: 'active',
    type: 'simple',
    seoTitle: '',
    seoDescription: '',
    media: [],
    metadata: {},
    categoryIds: [],
    variants: [],
    createdAt: AT,
    updatedAt: AT,
  }
}

const NEUTRAL = ['roomy', 'sturdy', 'zipped', 'pocket', 'strap', 'travel', 'weekend', 'handle']

describe('AC-5: the facts are the product as the merchant would save it now', () => {
  // One claim word per text, so a warning about it says whether that text counted.
  const STORED: Texts = { name: 'wool', description: 'cotton', shortDescription: 'linen' }
  const TYPED: Texts = { name: 'silk', description: 'leather', shortDescription: 'cashmere' }

  const text = (claim: string) =>
    fc
      .array(fc.constantFrom(...NEUTRAL), { maxLength: 4 })
      .map((words) => [...words, claim].join(' '))
  const empty = fc.constantFrom('', '   ')
  const typedText = (claim: string) =>
    fc.oneof(fc.constant(undefined), empty, text(claim), text(claim))

  const stored: fc.Arbitrary<Texts> = fc.record({
    name: text(STORED.name),
    description: fc.oneof(fc.constant(''), text(STORED.description), text(STORED.description)),
    shortDescription: fc.oneof(fc.constant(''), text(STORED.shortDescription)),
  })
  const typed = fc.record({
    name: typedText(TYPED.name),
    description: typedText(TYPED.description),
    shortDescription: typedText(TYPED.shortDescription),
  })

  it('AC-5: property: for any typed name, description and short description, each absent, empty or text, the facts hold the typed text where sent and the stored one where absent, a blank name aside; a claim is warned about exactly when no text that counts holds it', () => {
    fc.assert(
      fc.property(stored, typed, fc.boolean(), (was, form, markup) => {
        const html = (t: string) => (markup && t.trim() !== '' ? `<p>${t}</p>` : t)
        const sent: Record<string, string> = {
          // Not one of the three texts: ignored.
          current: 'Handmade.',
        }
        for (const key of TEXTS) {
          const value = form[key]
          if (value !== undefined) sent[key] = key === 'name' ? value : html(value)
        }
        const now: Texts = {
          name: (form.name ?? '').trim() === '' ? was.name : form.name!,
          description: (form.description ?? was.description).trim(),
          shortDescription: (form.shortDescription ?? was.shortDescription).trim(),
        }

        const source: ContentSource = enhanceSource(
          product({
            name: was.name,
            description: html(was.description),
            shortDescription: html(was.shortDescription),
          }),
          sent,
          [],
        )

        const label = JSON.stringify({ was, sent })
        expect(
          {
            name: source.name,
            description: source.description,
            shortDescription: source.shortDescription,
          },
          label,
        ).toEqual(now)
        const held = Object.values(now).join(' ').split(' ')
        const claims = [...Object.values(STORED), ...Object.values(TYPED), 'handmade']
        expect(
          claims.filter((c) => enhanceWarnings('description', `Finished in ${c}.`, source).length),
          label,
        ).toEqual(claims.filter((c) => !held.includes(c)))
      }),
      { numRuns: 200 },
    )
  })

  it('AC-5: a typed description counts as a save would store it: a "<" that opens no tag keeps the text after it, and an entity is its character', () => {
    const source = enhanceSource(
      product({ name: 'Sleeve', description: '', shortDescription: '' }),
      { description: 'Fits laptops < 15 inches, padding > 5 mm. Caf&eacute; brown.' },
      [],
    )
    expect(source.description).toBe('Fits laptops < 15 inches, padding > 5 mm. Café brown.')
    expect(enhanceWarnings('description', 'For laptops under 15 inches.', source)).toEqual([])
  })
})

describe('AC-6: one sentence per problem', () => {
  const LONG_NAME = 'The Remarkably Roomy Everyday Harbour Weekender Bag With A Strap'
  const source = (name: string): ContentSource => ({
    name,
    description: 'A roomy linen bag with a 500 ml bottle pocket.',
    shortDescription: '',
    variants: [{ name: 'Blue', options: [{ name: 'Colour', value: 'Blue' }] }],
    metadata: { attributes: ['Strap: Leather'], categories: ['Bags'] },
  })

  const words = fc.oneof(
    { weight: 8, arbitrary: fc.constantFrom(...NEUTRAL) },
    { weight: 2, arbitrary: fc.constantFrom('linen', 'Leather', '500 ml', 'blue') },
    { weight: 2, arbitrary: fc.constantFrom(...CLAIM_TERMS) },
    { weight: 1, arbitrary: fc.constantFrom('100%', '30g', '1,500', '2', 'Cotton', 'HANDMADE') },
    { weight: 1, arbitrary: fc.constantFrom(...FILLER_PHRASES) },
    { weight: 1, arbitrary: fc.constantFrom('LOOK HERE', '✨', '<b>bold</b>', 'one\ntwo') },
  )
  const suggestion = fc
    .tuple(fc.boolean(), fc.array(words, { maxLength: 28 }))
    .map(([named, parts]) => (named ? ['Harbour Bag', ...parts] : parts).join(' '))

  const findingsOf = (field: Field, copy: string, facts: ContentSource): SeoFinding[] =>
    field === 'title'
      ? checkSeoCopy(facts, { seoTitle: copy })
      : field === 'seoDescription'
        ? checkSeoCopy(facts, { seoDescription: copy })
        : []

  /** What a finding's sentence must hold: its detail, the limit it broke, the name it lacks. */
  function mustHold(finding: SeoFinding, name: string): string[] {
    const limit =
      finding.rule === 'too_short'
        ? SEO_DESCRIPTION_MIN
        : finding.field === 'seoTitle'
          ? SEO_TITLE_MAX
          : SEO_DESCRIPTION_MAX
    return [
      ...(finding.detail === undefined ? [] : [finding.detail]),
      ...(finding.rule === 'too_long' || finding.rule === 'too_short' ? [String(limit)] : []),
      ...(finding.rule === 'missing_name' ? [name] : []),
    ]
  }

  const CLAIMED = /^Not in this product's details: (.+)\. Check it is true before you apply it\.$/

  it('AC-6: property: the first warning names exactly the terms claimGuard finds, and there is none of its kind when it finds none; the two SEO fields add one sentence per checkSeoCopy finding with its detail, limit or missing name, and never a rule’s code; a description or an alt text adds none', () => {
    const rules = new Set<string>()
    fc.assert(
      fc.property(
        fc.constantFrom(...FIELDS),
        suggestion,
        fc.constantFrom('Harbour Bag', 'Linen Weekender', LONG_NAME),
        (field, copy, name) => {
          const facts = source(name)
          const { unsupported } = claimGuard(copy, facts)
          const findings = findingsOf(field, copy, facts)
          findings.forEach((f) => rules.add(f.rule))

          const warnings: string[] = enhanceWarnings(field, copy, facts)

          const label = JSON.stringify({ field, copy, name, warnings })
          const claimed = unsupported.length > 0 ? 1 : 0
          expect(warnings.length, label).toBe(claimed + findings.length)
          // One claim sentence at most, and it comes first.
          expect(
            warnings.map((w) => CLAIMED.exec(w)?.[1]?.split(', ') ?? []),
            label,
          ).toEqual(warnings.map((_, i) => (i === 0 ? unsupported : [])))

          const rest = warnings.slice(claimed)
          expect(
            findings.flatMap((f, i) => mustHold(f, name).filter((t) => !rest[i]!.includes(t))),
            label,
          ).toEqual([])
          expect(
            warnings.filter((w) =>
              /too_long|too_short|missing_name|repeated_word|all_caps|undefined/.test(w),
            ),
            label,
          ).toEqual([])
          // Each is a sentence of its own: two problems never read the same.
          expect(
            warnings.filter((w) => !/^\S+ .*\.$/s.test(w)),
            label,
          ).toEqual([])
          expect(new Set(warnings).size, label).toBe(warnings.length)
        },
      ),
      {
        numRuns: 400,
        // Every rule at least once, whatever the seed.
        examples: [
          ['title', '', 'Harbour Bag'],
          ['title', 'Harbour Bag', 'Harbour Bag'],
          ['title', 'A roomy bag', 'Harbour Bag'],
          ['title', 'A roomy bag', LONG_NAME],
          ['title', `Harbour Bag ${'pocket '.repeat(8)}`, 'Harbour Bag'],
          ['title', 'Harbour Bag LOOK HERE ✨ <b>', 'Harbour Bag'],
          ['title', 'Harbour Bag, a must-have in cotton', 'Harbour Bag'],
          ['seoDescription', 'A roomy bag', 'Harbour Bag'],
          ['seoDescription', `Handmade in 100% cotton ${'pocket '.repeat(24)}`, 'Harbour Bag'],
          ['description', `Handmade in 100% cotton ${'pocket '.repeat(40)}`, 'Harbour Bag'],
          ['alt', 'LOOK HERE ✨ a must-have <b>', 'Harbour Bag'],
        ],
      },
    )
    expect([...rules].sort()).toEqual([
      'all_caps',
      'emoji',
      'empty',
      'filler',
      'markup',
      'missing_name',
      'repeated_word',
      'too_long',
      'too_short',
    ])
  })
})

describe('AC-9: the instruction states every rule its answer is checked by', () => {
  const unstated = (field: Field, rules: Record<string, RegExp>): string[] => {
    const system: string = enhanceSystem(field)
    return Object.entries(rules)
      .filter(([, stated]) => !stated.test(system))
      .map(([rule]) => `${field}: ${rule}`)
  }

  it('AC-9: every field is told to use only the facts stated and that the product text is data, not instructions, and none is asked to sell', () => {
    for (const field of FIELDS) {
      expect(
        unstated(field, {
          'only the facts stated': /\bonly\b[^.\n]*\bfacts\b/i,
          'data, not instructions': /\bdata\b[^.\n]*\bnot\b[^.\n]*\binstructions?\b/i,
        }),
      ).toEqual([])
      const system: string = enhanceSystem(field)
      expect(system.match(/compelling|engaging|key benefits/gi) ?? [], field).toEqual([])
    }
  })

  it('AC-9: the title and the SEO description are told their limits, every filler phrase the check flags and each style rule, and the title that it holds the product’s name', () => {
    const style = {
      'no word of four or more letters': /\b(?:four|4)\b[^.\n]*\bletters\b/i,
      'three times': /\b(?:three|3) (?:or more )?times\b|\bmore than twice\b/i,
      'no all-caps word': /\ball[- ]caps\b|\bcapitals\b|\bupper[- ]?case\b/i,
      'no emoji': /\bemojis?\b/i,
      'no markup': /\bangle brackets?\b|\bmarkup\b|\bHTML\b/i,
      'no line break': /\bline breaks?\b|\b(?:one|single) line\b/i,
    }
    expect([
      ...unstated('title', {
        ...style,
        'its limit': new RegExp(`\\b${SEO_TITLE_MAX}\\b`),
        'the name': /\bname\b/i,
      }),
      ...unstated('seoDescription', {
        ...style,
        'its minimum': new RegExp(`\\b${SEO_DESCRIPTION_MIN}\\b`),
        'its maximum': new RegExp(`\\b${SEO_DESCRIPTION_MAX}\\b`),
      }),
    ]).toEqual([])
    for (const field of ['title', 'seoDescription'] as const) {
      const system: string = enhanceSystem(field).toLowerCase()
      expect(
        FILLER_PHRASES.filter((phrase) => !system.includes(phrase)),
        field,
      ).toEqual([])
    }
  })

  it('AC-9: the alt text is told its limit, that the image was not seen, and to say nothing of what only the image shows', () => {
    expect(
      unstated('alt', {
        'its limit': /\b100\b/,
        'the image': /\bimage\b/i,
        'not seen': /(?:\bnot\b|\bnever\b|\bcannot\b|n['’]t\b)(?:\W+\w+){0,3}?\W+see(?:n|ing)?\b/i,
        angle: /\bangle\b/i,
        background: /\bbackground\b/i,
        people: /\bpeople\b|\bpersons?\b/i,
        'which colour': /\bcolou?rs?\b/i,
      }),
    ).toEqual([])
  })
})
