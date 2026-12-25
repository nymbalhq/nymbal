import { currencyExponent, type Variant } from '@nymbalhq/types'
import { parseMoney, toMoneyInput } from './money'

const MAX_WEIGHT_GRAMS = 1_000_000

/** Whole grams from 0 to 1,000,000, null for an empty field, undefined for anything else. */
export function parseWeight(text: string): number | null | undefined {
  const trimmed = text.trim()
  if (trimmed === '') return null
  if (!/^\d+$/.test(trimmed)) return undefined
  const grams = Number(trimmed)
  return grams <= MAX_WEIGHT_GRAMS ? grams : undefined
}

/** Text in a variant's price or weight box that cannot be read as one. */
export interface UnreadEntry {
  field: 'price' | 'weight'
  text: string
}

/** What to type instead of `text`, or null unless its commas can only be grouping: 1,200 KWD may be 1.200. */
function readingOf({ field, text }: UnreadEntry, currency: string): string | null {
  if (!/^[1-9]\d{0,2}(,\d{3})+(\.\d+)?$/.test(text)) return null
  const plain = text.replaceAll(',', '')
  if (field === 'weight') return parseWeight(plain) === undefined ? null : plain
  if (currencyExponent(currency) >= 3 && /^\d+,\d+$/.test(text)) return null
  const price = parseMoney(plain, currency)
  return price === null ? null : toMoneyInput(price, currency)
}

/** The line that says `entry` was not used and what `kept` holds in its place. */
export function unreadLine(
  entry: UnreadEntry,
  kept: Pick<Variant, 'priceMinor' | 'weightGrams'>,
  currency: string,
): string {
  const text = entry.text.trim()
  const reading = readingOf({ ...entry, text }, currency)
  const type = reading === null ? '' : ` Type ${reading}.`
  if (entry.field === 'price') {
    return `"${text}" is not a price, so ${toMoneyInput(kept.priceMinor, currency)} was kept.${type}`
  }
  const outcome =
    kept.weightGrams === null ? 'the weight was left empty' : `${kept.weightGrams} was kept`
  return `"${text}" is not a weight in whole grams, 0 to ${MAX_WEIGHT_GRAMS}, so ${outcome}.${type}`
}
