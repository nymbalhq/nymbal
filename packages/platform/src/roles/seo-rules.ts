import type { CATEGORY_ROLE_FIELDS, CONTENT_ROLE_FIELDS } from '@nymbalhq/config'
import type { Category, ProductSnapshot } from '@nymbalhq/types'
import { contactGuard, holdsWhole, sourceParts, type ContentSource } from './claims.js'

export type ContentRoleField = (typeof CONTENT_ROLE_FIELDS)[number]
export type CategoryRoleField = (typeof CATEGORY_ROLE_FIELDS)[number]

export const SEO_TITLE_MAX = 60
export const SEO_DESCRIPTION_MIN = 70
export const SEO_DESCRIPTION_MAX = 155
export const GUIDE_MIN = 400
export const GUIDE_MAX = 2400
const GUIDE_PARAGRAPHS_MIN = 2
const GUIDE_PARAGRAPHS_MAX = 8

/** Stock marketing phrases no SEO copy of the role's may hold. */
export const FILLER_PHRASES: readonly string[] = [
  'look no further',
  'elevate your',
  'unleash',
  'game-changer',
  'game changer',
  'must-have',
  'best-in-class',
  'second to none',
  'take it to the next level',
]

export interface SeoFinding {
  field: CategoryRoleField
  rule:
    | 'empty'
    | 'too_long'
    | 'too_short'
    | 'missing_name'
    | 'repeated_word'
    | 'all_caps'
    | 'emoji'
    | 'markup'
    | 'filler'
    | 'paragraphs'
    | 'link'
    | 'price'
  detail?: string
}

/** Length in Unicode code points, so an accented or astral character counts once. */
const length = (s: string) => [...s].length

/** A title holds the name, any case; a name too long for a title is held by its first three words, in order. */
function holdsName(title: string, name: string): boolean {
  const lower = title.toLowerCase()
  const trimmed = name.trim()
  if (length(trimmed) <= SEO_TITLE_MAX) return lower.includes(trimmed.toLowerCase())
  let from = 0
  for (const word of trimmed.toLowerCase().split(/\s+/).slice(0, 3)) {
    const at = lower.indexOf(word, from)
    if (at < 0) return false
    from = at + word.length
  }
  return true
}

const WORD = /\p{L}+/gu

/** The SEO fields' own rule: no word of four or more letters three times. */
function repeatedFindings(field: ContentRoleField, text: string): SeoFinding[] {
  const counts = new Map<string, number>()
  for (const [word] of text.matchAll(WORD)) {
    if (length(word) < 4) continue
    const lower = word.toLowerCase()
    counts.set(lower, (counts.get(lower) ?? 0) + 1)
  }
  const repeated = [...counts].filter(([, n]) => n > 2).map(([word]) => word)
  return repeated.length > 0 ? [{ field, rule: 'repeated_word', detail: repeated.join(', ') }] : []
}

/**
 * The rules every field shares: no shouting, emoji, markup (`markup` matches what counts as markup in the field) or
 * filler.
 */
function styleFindings(
  field: CategoryRoleField,
  text: string,
  capsHeld: ReadonlySet<string>,
  markup: RegExp,
) {
  const findings: SeoFinding[] = []
  const shouted = [...text.matchAll(WORD)]
    .map(([word]) => word)
    .filter((w) => length(w) >= 4 && w === w.toUpperCase() && w !== w.toLowerCase())
    .filter((w) => !capsHeld.has(w))
  if (shouted.length > 0) findings.push({ field, rule: 'all_caps', detail: shouted.join(', ') })

  if (/\p{Extended_Pictographic}/u.test(text)) findings.push({ field, rule: 'emoji' })
  if (markup.test(text)) findings.push({ field, rule: 'markup' })

  const lower = text.toLowerCase()
  const filler = FILLER_PHRASES.filter((phrase) => holdsWhole(lower, phrase))
  if (filler.length > 0) findings.push({ field, rule: 'filler', detail: filler.join(', ') })
  return findings
}

/** A single-line field holds no tag bracket and no line break. */
const SEO_MARKUP = /[<>\r\n]/
/** A guide holds no tag bracket; its line breaks are its paragraphs. */
const GUIDE_MARKUP = /[<>]/
const LINK = /https?:\/\/|www\./i
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * A number beside a currency sign, on either side: `$25`, `£ 9.99`, `25€`. Fixed and apart from the store's code,
 * because a pattern holding both, built on each call, now and then missed `25€` under Vitest.
 */
const PRICE_SIGN = /[$£€¥]\s?\d|\d\s?[$£€¥]/

/** A number beside the store's currency code as a word of its own, on either side: `25 GBP`, `GBP 25`. */
const priceCodeOf = (currency: string) =>
  new RegExp(`(?<!\\p{L})${escape(currency)}\\s?\\d|\\d\\s?${escape(currency)}(?!\\p{L})`, 'u')

/** `text` less every place it holds the category's name in the form `holdsName` accepts, so a name is no price. */
function withoutName(text: string, name: string): string {
  const trimmed = name.trim()
  const held =
    length(trimmed) <= SEO_TITLE_MAX ? trimmed : trimmed.split(/\s+/).slice(0, 3).join(' ')
  return held === '' ? text : text.replace(new RegExp(escape(held), 'giu'), ' ')
}

/** A guide's paragraphs as the storefronts split them: on blank lines, a line of spaces counting as blank. */
const paragraphsOf = (guide: string) =>
  guide
    .replace(/\r\n/g, '\n')
    .split(/\n\s*\n/)
    .filter((paragraph) => paragraph.trim() !== '')

/** The all-caps words of four or more letters the product's own text holds in caps (an acronym such as RFID). */
function capsWordsOf(source: ContentSource): Set<string> {
  const held = new Set<string>()
  for (const part of sourceParts(source)) {
    for (const [word] of part.matchAll(WORD)) {
      if (word === word.toUpperCase() && word !== word.toLowerCase()) held.add(word)
    }
  }
  return held
}

/** What breaks the copy rules in `copy`, field by field; `[]` passes. A field left out is not checked. */
export function checkSeoCopy(
  source: ContentSource,
  copy: { seoTitle?: string; seoDescription?: string },
): SeoFinding[] {
  const capsHeld = capsWordsOf(source)
  const findings: SeoFinding[] = []
  if (copy.seoTitle !== undefined) {
    const title = copy.seoTitle.trim()
    if (title === '') {
      findings.push({ field: 'seoTitle', rule: 'empty' })
    } else {
      if (length(title) > SEO_TITLE_MAX)
        findings.push({ field: 'seoTitle', rule: 'too_long', detail: String(length(title)) })
      if (!holdsName(title, source.name)) findings.push({ field: 'seoTitle', rule: 'missing_name' })
      findings.push(...repeatedFindings('seoTitle', title))
      findings.push(...styleFindings('seoTitle', title, capsHeld, SEO_MARKUP))
    }
  }
  if (copy.seoDescription !== undefined) {
    const description = copy.seoDescription.trim()
    const n = length(description)
    if (description === '') {
      findings.push({ field: 'seoDescription', rule: 'empty' })
    } else {
      if (n < SEO_DESCRIPTION_MIN)
        findings.push({ field: 'seoDescription', rule: 'too_short', detail: String(n) })
      if (n > SEO_DESCRIPTION_MAX)
        findings.push({ field: 'seoDescription', rule: 'too_long', detail: String(n) })
      findings.push(...repeatedFindings('seoDescription', description))
      findings.push(...styleFindings('seoDescription', description, capsHeld, SEO_MARKUP))
    }
  }
  return findings
}

/**
 * Whether the current guide breaks the guide's rules (`[]` passes): 400 to 2400 code points after trim, 2 to 8
 * paragraphs, the category's name, the shared style rules but repeated words, no link and no price. A web or email
 * address the source does not state counts as a link. A price is a number beside a currency sign or `currency`, the
 * store's code, which the next price edit would make wrong. The category's own name is not read for a price ("Gifts
 * under £25").
 */
export function checkGuide(source: ContentSource, guide: string, currency: string): SeoFinding[] {
  const text = guide.trim()
  const n = length(text)
  const findings: SeoFinding[] = []
  if (n < GUIDE_MIN) findings.push({ field: 'guide', rule: 'too_short', detail: String(n) })
  if (n > GUIDE_MAX) findings.push({ field: 'guide', rule: 'too_long', detail: String(n) })
  const paragraphs = paragraphsOf(text).length
  if (paragraphs < GUIDE_PARAGRAPHS_MIN || paragraphs > GUIDE_PARAGRAPHS_MAX)
    findings.push({ field: 'guide', rule: 'paragraphs', detail: String(paragraphs) })
  if (!holdsName(text, source.name)) findings.push({ field: 'guide', rule: 'missing_name' })
  findings.push(...styleFindings('guide', text, capsWordsOf(source), GUIDE_MARKUP))
  const addresses = contactGuard(text, source)
  if (addresses.length > 0)
    findings.push({ field: 'guide', rule: 'link', detail: addresses.join(', ') })
  else if (LINK.test(text)) findings.push({ field: 'guide', rule: 'link' })
  const priced = withoutName(text, source.name)
  if (PRICE_SIGN.test(priced) || priceCodeOf(currency).test(priced))
    findings.push({ field: 'guide', rule: 'price' })
  return findings
}

/** Whether a stored SEO field needs the role: blank, past its length bound, or (a title) missing the name. */
function seoFieldFails(field: ContentRoleField, stored: string, name: string): boolean {
  const value = stored.trim()
  if (value === '') return true
  if (field === 'seoTitle') return length(value) > SEO_TITLE_MAX || !holdsName(value, name)
  const n = length(value)
  return n < SEO_DESCRIPTION_MIN || n > SEO_DESCRIPTION_MAX
}

/**
 * Whether the product's current copy needs the role: one of the declared `fields` is blank, past its length bound,
 * or (a title) missing the name, or (a description) under its minimum. An undeclared field is never read, so a
 * product the role could not fix is never a candidate.
 */
export function needsReview(
  product: ProductSnapshot,
  fields: readonly ContentRoleField[],
): boolean {
  return fields.some((field) => seoFieldFails(field, product[field], product.name))
}

/**
 * The ones of `fields` the category's copy fails, in their order; `[]` when all pass. The SEO fields fail as a
 * product's do; a guide only when blank, so a guide the merchant wrote is never put up for replacement.
 */
export function categoryNeedsReview(
  category: Category,
  fields: readonly CategoryRoleField[],
): CategoryRoleField[] {
  return fields.filter((field) =>
    field === 'guide'
      ? category.guide.trim() === ''
      : seoFieldFails(field, category[field], category.name),
  )
}
