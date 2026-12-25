import fc from 'fast-check'
import { currencyExponent } from '@nymbalhq/types'
import { describe, expect, it } from 'vitest'
import { parseMoney, toMoneyInput } from './money'
import { parseWeight, unreadLine } from './variant-entry'

// What the product page says about a price or weight it could not read: the text, the value kept in its place and,
// only when a grouping comma leaves the text one reading, what to type instead.

const row = { priceMinor: 2500, weightGrams: 300 }
const price = (text: string, currency: string) =>
  unreadLine({ field: 'price', text }, row, currency)
const weight = (text: string, weightGrams: number | null = 300) =>
  unreadLine({ field: 'weight', text }, { ...row, weightGrams }, 'GBP')

describe('the line for a price or weight that cannot be read', () => {
  // Kills: two decimals assumed for every currency; a decimal comma (12,50, or 1,200 in dinars) read as grouping.
  it('names the text and the price kept in the currency’s digits, and says what to type only when the text has one reading', () => {
    expect({
      grouped: price('1,200.00', 'GBP'),
      groupedWhole: price('1,200', 'GBP'),
      yen: price('1,200', 'JPY'),
      yenWithDecimals: price('1,200.00', 'JPY'),
      dinarsEitherWay: price('1,200', 'KWD'),
      dinars: price('1,200.000', 'KWD'),
      decimalComma: price('12,50', 'GBP'),
      misgrouped: price('12,00.00', 'GBP'),
      zeroGroup: price('0,200', 'GBP'),
      word: price('abc', 'GBP'),
    }).toEqual({
      grouped: '"1,200.00" is not a price, so 25.00 was kept. Type 1200.00.',
      groupedWhole: '"1,200" is not a price, so 25.00 was kept. Type 1200.00.',
      yen: '"1,200" is not a price, so 2500 was kept. Type 1200.',
      yenWithDecimals: '"1,200.00" is not a price, so 2500 was kept.',
      dinarsEitherWay: '"1,200" is not a price, so 2.500 was kept.',
      dinars: '"1,200.000" is not a price, so 2.500 was kept. Type 1200.000.',
      decimalComma: '"12,50" is not a price, so 25.00 was kept.',
      misgrouped: '"12,00.00" is not a price, so 25.00 was kept.',
      zeroGroup: '"0,200" is not a price, so 25.00 was kept.',
      word: '"abc" is not a price, so 25.00 was kept.',
    })
  })

  // Kills: a weight offered that the box would refuse again; "null g was kept" where the variant had no weight.
  it('says which weights are read, the grams kept or that there were none, and what to type only when that would be read', () => {
    const rule = 'is not a weight in whole grams, 0 to 1000000'
    expect({
      grouped: weight('1,200'),
      decimal: weight('1.5'),
      tooHeavy: weight('2,000,000'),
      none: weight('abc', null),
    }).toEqual({
      grouped: `"1,200" ${rule}, so 300 was kept. Type 1200.`,
      decimal: `"1.5" ${rule}, so 300 was kept.`,
      tooHeavy: `"2,000,000" ${rule}, so 300 was kept.`,
      none: `"abc" ${rule}, so the weight was left empty.`,
    })
  })

  // Kills: an offer that is itself unreadable, or reads as another amount than the one grouped.
  it('property: what it says to type for a grouped amount is read as that amount', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('GBP', 'JPY', 'KWD'),
        fc.integer({ min: 1_000, max: 1_000_000 }),
        (currency, whole) => {
          const digits = currencyExponent(currency)
          const minor = whole * 10 ** digits
          const text = new Intl.NumberFormat('en-GB', { minimumFractionDigits: digits }).format(
            whole,
          )
          const typed = /Type (\S+)\.$/
          expect(parseMoney(typed.exec(price(text, currency))![1]!, currency)).toBe(minor)
          expect(price(text, currency)).toContain(`Type ${toMoneyInput(minor, currency)}.`)
          const grams = typed.exec(weight(whole.toLocaleString('en-GB')))![1]!
          expect(parseWeight(grams)).toBe(whole)
        },
      ),
    )
  })
})
