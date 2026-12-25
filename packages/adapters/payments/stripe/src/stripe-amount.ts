// Nymbal counts in ISO 4217 minor units; Stripe counts ISK and UGX with two decimals (always 00) and MGA with none
// (https://docs.stripe.com/currencies). Every other currency Stripe offers counts the same on both sides.

/** What an ISO amount is multiplied or divided by to become Stripe's. */
const TO_STRIPE: Readonly<Record<string, { times: number } | { over: number }>> = {
  ISK: { times: 100 },
  UGX: { times: 100 },
  MGA: { over: 100 },
}

/** `amountMinor` (ISO 4217 minor units) as Stripe's `amount`; null when Stripe cannot take it exactly. */
export function toStripeAmount(amountMinor: number, currency: string): number | null {
  const factor = TO_STRIPE[currency.toUpperCase()]
  if (factor === undefined) return amountMinor
  if ('times' in factor) return amountMinor * factor.times
  return amountMinor % factor.over === 0 ? amountMinor / factor.over : null
}

/** Stripe's `amount` in ISO 4217 minor units. */
export function fromStripeAmount(amount: number, currency: string): number {
  const factor = TO_STRIPE[currency.toUpperCase()]
  if (factor === undefined) return amount
  return 'times' in factor ? amount / factor.times : amount * factor.over
}
