import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { CURRENCY_MINOR_UNITS } from '@nymbalhq/types'
import { fromStripeAmount, toStripeAmount } from './stripe-amount.js'

// Stripe's digits are written out here, from https://docs.stripe.com/currencies, and never read from the code under
// test: its zero-decimal list, less UGX, which its special cases send with two decimals, as they do ISK.
const STRIPE_ZERO_DECIMAL = new Set(
  'BIF CLP DJF GNF JPY KMF KRW MGA PYG RWF VND VUV XAF XOF XPF'.split(' '),
)
const STRIPE_THREE_DECIMAL = new Set('BHD JOD KWD OMR TND'.split(' '))
/** In the ISO table, and in no country's list at Stripe. */
const NOT_AT_STRIPE = new Set('UYI CLF UYW IQD LYD'.split(' '))

function stripeDigits(code: string): number {
  if (STRIPE_ZERO_DECIMAL.has(code)) return 0
  return STRIPE_THREE_DECIMAL.has(code) ? 3 : 2
}

const CODES = Object.keys(CURRENCY_MINOR_UNITS)

describe('an amount on its way to and from Stripe', () => {
  // Defect: a factor missing, upside down or given to a wrong currency (UGX read from the zero-decimal list).
  it("AC-1: one major unit of every currency Stripe offers becomes Stripe's amount for one major unit", () => {
    const offered = CODES.filter((code) => !NOT_AT_STRIPE.has(code))
    const sent = offered.map((code) => [
      code,
      toStripeAmount(10 ** CURRENCY_MINOR_UNITS[code]!, code),
    ])

    expect(sent).toEqual(offered.map((code) => [code, 10 ** stripeDigits(code)]))
    expect(Object.fromEntries(sent)).toMatchObject({
      ISK: 100,
      UGX: 100,
      MGA: 1,
      JPY: 1,
      GBP: 100,
      KWD: 1000,
    })
  })

  // Defect: an amount rounded, a code converted in one case only, or two directions that differ.
  it('AC-2: property: over every currency, in any case, an amount comes back from Stripe as it went, whole all the way; only an ariary amount with cents has no Stripe amount', () => {
    const amounts = fc.oneof(
      fc.integer({ min: 0, max: 99_999_999 }),
      fc.integer({ min: 0, max: 999_999 }).map((whole) => whole * 100),
    )
    for (const code of CODES) {
      fc.assert(
        fc.property(amounts, (amountMinor) => {
          const sent = toStripeAmount(amountMinor, code)
          const lower = code.toLowerCase()

          expect(sent === null, code).toBe(code === 'MGA' && amountMinor % 100 !== 0)
          expect(toStripeAmount(amountMinor, lower), lower).toBe(sent)
          if (sent === null) return
          expect(Number.isInteger(sent), code).toBe(true)
          expect(fromStripeAmount(sent, code), code).toBe(amountMinor)
          expect(fromStripeAmount(sent, lower), lower).toBe(amountMinor)
        }),
        { numRuns: 50 },
      )
    }
  })
})
