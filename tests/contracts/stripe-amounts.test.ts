import { createServer, type Server } from 'node:http'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { randomUUID } from 'node:crypto'
import fc from 'fast-check'
import Stripe from 'stripe'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createStripePaymentsAdapter } from '@nymbalhq/payments-stripe'
import { PaymentError, type Logger, type PaymentsAdapter } from '@nymbalhq/types'
import { startStripeFake, type StripeFake } from '../fixtures/stripe-api/server.mjs'

// Nymbal counts in ISO 4217 minor units and Stripe in its own, which differ for ISK, UGX and MGA. Two wrongs agree with
// each other here (an amount sent and read back unconverted), so every case reads what crossed the wire, and works out
// what should have from the digits below, never from the adapter.

const SECRET_KEY = 'sk_test_mock'
const WEBHOOK_SECRET = 'whsec_test_mock'

/** Each currency's digits, in ISO 4217 and at Stripe (https://docs.stripe.com/currencies). */
const DIGITS = {
  ISK: { iso: 0, stripe: 2 },
  UGX: { iso: 0, stripe: 2 },
  MGA: { iso: 2, stripe: 0 },
  GBP: { iso: 2, stripe: 2 },
  JPY: { iso: 0, stripe: 0 },
  KWD: { iso: 3, stripe: 3 },
} as const
type Currency = keyof typeof DIGITS
const CURRENCIES = Object.keys(DIGITS) as Currency[]

function atStripe(amountMinor: number, currency: Currency): number {
  return (amountMinor * 10 ** DIGITS[currency].stripe) / 10 ** DIGITS[currency].iso
}

/** The smallest amount both sides can hold: a whole ariary, else one minor unit. */
function step(currency: Currency): number {
  return currency === 'MGA' ? 100 : 1
}

/** A refund inside a capture inside a payment, each strictly smaller than the next, in steps of the currency. */
const nested = fc
  .tuple(
    fc.integer({ min: 1, max: 99_999 }),
    fc.integer({ min: 1, max: 99_999 }),
    fc.integer({ min: 1, max: 99_999 }),
  )
  .map(([a, b, c]) => ({ refund: a, capture: a + b, total: a + b + c }))

let fake: StripeFake

beforeAll(async () => {
  fake = await startStripeFake({ host: '127.0.0.1', secretKey: SECRET_KEY })
})

afterAll(async () => {
  await fake.close()
})

/** An adapter on the server at `port`, with every error it logs. */
function stripeAt(port: number): { stripe: PaymentsAdapter; errors: unknown[][] } {
  const errors: unknown[][] = []
  const logger: Logger = {
    trace: () => {},
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: (...args: unknown[]) => {
      errors.push(args)
    },
    child: () => logger,
  }
  const stripe = createStripePaymentsAdapter({
    logger,
    config: {
      secretKey: SECRET_KEY,
      webhookSecret: WEBHOOK_SECRET,
      host: '127.0.0.1',
      port,
      protocol: 'http',
    },
  })
  return { stripe, errors }
}

/** An intent made at the fake directly, its amount in Stripe's units, so no set-up goes through the adapter. */
async function heldIntent(
  amount: number,
  currency: string,
  state: 'paid' | 'unpaid',
): Promise<string> {
  const answer = await fetch(`${fake.url}/v1/payment_intents`, {
    method: 'POST',
    headers: { authorization: `Bearer ${SECRET_KEY}` },
    body: new URLSearchParams({
      amount: String(amount),
      currency,
      ...(state === 'paid' && { confirm: 'true', payment_method: 'pm_card_visa' }),
    }),
  })
  const intent = (await answer.json()) as { id: string }
  expect(answer.status, JSON.stringify(intent)).toBe(200)
  return intent.id
}

type Sent = [request: string, amount: string | undefined]

/** What `act` answered (or the failure, as text) and every request it made: `POST /v1/refunds` and its amount. */
async function watch<T>(act: () => Promise<T>): Promise<{ answer: T | string; sent: Sent[] }> {
  const from = fake.received.length
  const answer = await act().catch((err: unknown) => String(err))
  const sent = fake.received
    .slice(from)
    .map(
      (r): Sent => [
        `${r.method} ${r.path.replace(/pi_\d+/, ':id')}`,
        r.params['amount'] ?? r.params['amount_to_capture'],
      ],
    )
  return { answer, sent }
}

function posts(sent: Sent[]): Sent[] {
  return sent.filter(([request]) => request.startsWith('POST'))
}

async function failureOf(call: Promise<unknown>): Promise<{ code: string; message: string }> {
  return call.then(
    (value) => ({ code: `none: answered ${JSON.stringify(value)}`, message: '' }),
    (err: unknown) =>
      err instanceof PaymentError
        ? { code: err.code, message: err.message }
        : { code: `not a PaymentError: ${String(err)}`, message: '' },
  )
}

const REASON = 'requested_by_customer'

describe('what Stripe is asked to move, and what it says it moved', () => {
  // Defect: any one of the crossings passes the number through.
  it("AC-3: property: a payment is created, read, captured in part, refunded in part and its refunds listed: each request carries Stripe's amount and each answer the amount asked for", async () => {
    await fc.assert(
      fc.asyncProperty(nested, async (steps) => {
        const { stripe } = stripeAt(fake.port)
        for (const currency of CURRENCIES) {
          const total = steps.total * step(currency)
          const capture = steps.capture * step(currency)
          const refund = steps.refund * step(currency)

          const { answer, sent } = await watch(async () => {
            const created = await stripe.createPaymentIntent({ amountMinor: total, currency })
            const read = await stripe.getPaymentIntent(created.id)
            const captured = await stripe.capturePayment(created.id, capture)
            const refunded = await stripe.refund(created.id, refund, REASON, { currency })
            const listed = await stripe.listRefunds(created.id)
            return {
              created: [created.amountMinor, created.currency],
              read: [read.amountMinor, read.currency],
              captured: [captured.capturedAmountMinor, captured.currency],
              refunded: [refunded.amountMinor, refunded.currency],
              listed: listed.map((r) => [r.amountMinor, r.currency]),
            }
          })

          expect(posts(sent), currency).toEqual([
            ['POST /v1/payment_intents', String(atStripe(total, currency))],
            ['POST /v1/payment_intents/:id/capture', String(atStripe(capture, currency))],
            ['POST /v1/refunds', String(atStripe(refund, currency))],
          ])
          expect(answer).toEqual({
            created: [total, currency],
            read: [total, currency],
            captured: [capture, currency],
            refunded: [refund, currency],
            listed: [[refund, currency]],
          })
        }
      }),
      { numRuns: 15 },
    )
  }, 30_000)

  // Defect: the charge made with no shopper present keeps its own, unconverted amount, or answers with Stripe's.
  it("AC-3: property: a saved card's charge and its refund carry Stripe's amount and answer the amount asked for", async () => {
    await fc.assert(
      fc.asyncProperty(nested, async (steps) => {
        const { stripe } = stripeAt(fake.port)
        for (const currency of CURRENCIES) {
          const total = steps.total * step(currency)
          const refund = steps.refund * step(currency)

          const { answer, sent } = await watch(async () => {
            const charged = await stripe.chargeSavedCard!({
              customerRef: 'cus_amounts',
              paymentMethodRef: 'pm_card_visa',
              amountMinor: total,
              currency,
              idempotencyKey: randomUUID(),
            })
            if (charged.status !== 'captured') throw new Error(JSON.stringify(charged))
            const refunded = await stripe.refund(charged.paymentId, refund, REASON, { currency })
            return {
              charged: [charged.amountMinor, charged.currency],
              refunded: [refunded.amountMinor, refunded.currency],
            }
          })

          expect(posts(sent), currency).toEqual([
            ['POST /v1/payment_intents', String(atStripe(total, currency))],
            ['POST /v1/refunds', String(atStripe(refund, currency))],
          ])
          expect(answer).toEqual({ charged: [total, currency], refunded: [refund, currency] })
        }
      }),
      { numRuns: 15 },
    )
  }, 30_000)

  // Defect: only the undelegated create converts, so an agent's checkout charges the wrong amount.
  it("AC-3: property: a create confirmed with an agent's token carries Stripe's amount and answers the amount asked for", async () => {
    await fc.assert(
      fc.asyncProperty(nested, async (steps) => {
        const { stripe } = stripeAt(fake.port)
        for (const currency of CURRENCIES) {
          const total = steps.total * step(currency)

          const { answer, sent } = await watch(async () => {
            const intent = await stripe.createPaymentIntent({
              amountMinor: total,
              currency,
              delegatedToken: 'spt_amounts',
            })
            return [intent.status, intent.amountMinor, intent.currency]
          })

          expect(posts(sent), currency).toEqual([
            ['POST /v1/payment_intents', String(atStripe(total, currency))],
          ])
          expect(answer).toEqual(['succeeded', total, currency])
        }
      }),
      { numRuns: 15 },
    )
  }, 30_000)
})

describe('what a Stripe webhook reports', () => {
  const signer = new Stripe(SECRET_KEY)

  function signed(type: string, object: Record<string, unknown>): [string, string] {
    const payload = JSON.stringify({
      id: `evt_${randomUUID()}`,
      object: 'event',
      api_version: '2025-02-24.acacia',
      created: Math.floor(Date.now() / 1000),
      type,
      data: { object },
    })
    return [payload, signer.webhooks.generateTestHeaderString({ payload, secret: WEBHOOK_SECRET })]
  }

  // Defect: a webhook reports Stripe's number, so a paid order is refused as paid in another amount.
  it("AC-4: property: a signed capture, with or without amount_received, and a signed refund give the order's amount and the upper-case code in ISK, UGX and MGA", async () => {
    await fc.assert(
      fc.asyncProperty(nested, async (steps) => {
        const { stripe } = stripeAt(fake.port)
        for (const currency of ['ISK', 'UGX', 'MGA'] as const) {
          const total = steps.total * step(currency)
          const capture = steps.capture * step(currency)
          const refund = steps.refund * step(currency)
          const intent = {
            id: 'pi_hook',
            object: 'payment_intent',
            amount: atStripe(total, currency),
            currency: currency.toLowerCase(),
            status: 'succeeded',
          }

          const events = [
            signed('payment_intent.succeeded', {
              ...intent,
              amount_received: atStripe(capture, currency),
            }),
            signed('payment_intent.succeeded', intent),
            signed('charge.refunded', {
              id: 'ch_hook',
              object: 'charge',
              payment_intent: intent.id,
              amount: atStripe(total, currency),
              amount_refunded: atStripe(refund, currency),
              currency: intent.currency,
            }),
          ]
          const reported: unknown[] = []
          for (const [payload, signature] of events) {
            const result = await stripe.parseWebhook(payload, signature)
            reported.push([result.kind, result.amountMinor, result.currency])
          }

          expect(reported).toEqual([
            ['payment.captured', capture, currency],
            ['payment.captured', total, currency],
            ['payment.refunded', refund, currency],
          ])
        }
      }),
      { numRuns: 30 },
    )
  })
})

describe('an amount that comes with no currency', () => {
  // Defect: the currency is ignored or guessed, or every refund costs a second request.
  it('AC-5: a refund that names its currency looks nothing up; a refund or capture with an amount and no currency reads the payment once and sends the right amount; with no amount neither looks up', async () => {
    const { stripe } = stripeAt(fake.port)
    const paid = await heldIntent(200_000, 'isk', 'paid')
    const paidToo = await heldIntent(200_000, 'isk', 'paid')
    const unpaid = await heldIntent(200_000, 'isk', 'unpaid')
    const unpaidToo = await heldIntent(200_000, 'isk', 'unpaid')

    const named = await watch(() => stripe.refund(paid, 300, REASON, { currency: 'ISK' }))
    const unnamed = await watch(() =>
      stripe.refund(paid, 500, REASON, { idempotencyKey: randomUUID() }),
    )
    const captured = await watch(() => stripe.capturePayment(unpaid, 700))
    const refundedWhole = await watch(() => stripe.refund(paidToo))
    const capturedWhole = await watch(() => stripe.capturePayment(unpaidToo))

    const lookup: Sent = ['GET /v1/payment_intents/:id', undefined]
    expect({
      named: named.sent,
      unnamed: unnamed.sent,
      captured: captured.sent,
      refundedWhole: refundedWhole.sent,
      capturedWhole: capturedWhole.sent,
    }).toEqual({
      named: [['POST /v1/refunds', String(atStripe(300, 'ISK'))]],
      unnamed: [lookup, ['POST /v1/refunds', String(atStripe(500, 'ISK'))]],
      captured: [lookup, ['POST /v1/payment_intents/:id/capture', String(atStripe(700, 'ISK'))]],
      refundedWhole: [['POST /v1/refunds', undefined]],
      capturedWhole: [['POST /v1/payment_intents/:id/capture', undefined]],
    })
  })
})

describe('an ariary amount with cents, which Stripe cannot take', () => {
  /** Ar 1,234.50. */
  const amountMinor = 123_450
  const currency = 'MGA'

  // Defect: the amount is rounded and charged, a fraction is sent, or nobody but the shopper learns why.
  it('AC-6: creating the payment, with or without a token, is intent_failed naming the currency and the amount, logs one error and sends Stripe nothing', async () => {
    for (const delegated of [{}, { delegatedToken: 'spt_amounts' }]) {
      const { stripe, errors } = stripeAt(fake.port)
      const { answer, sent } = await watch(() =>
        failureOf(stripe.createPaymentIntent({ amountMinor, currency, ...delegated })),
      )

      expect(posts(sent)).toEqual([])
      expect(answer).toMatchObject({
        code: 'payment.intent_failed',
        message: expect.stringMatching(/MGA.*1234\.50|1234\.50.*MGA/) as string,
      })
      expect(errors).toHaveLength(1)
    }
  })

  // Defect: the refund is left refund_unknown, and so pending for good, though no money moved.
  it('AC-6: refunding it is refund_rejected, whether the refund names the currency or the payment does, and sends no refund', async () => {
    const { stripe } = stripeAt(fake.port)
    const paid = await heldIntent(2000, 'mga', 'paid')
    for (const opts of [{ currency }, undefined]) {
      const { answer, sent } = await watch(() =>
        failureOf(stripe.refund(paid, amountMinor, REASON, opts)),
      )

      expect(posts(sent)).toEqual([])
      expect(answer).toMatchObject({ code: 'payment.refund_rejected' })
    }
  })

  // Defect: the charge is sent rounded, or the method that never throws throws.
  it('AC-6: charging a saved card answers card_refused with the reason and sends no charge', async () => {
    const { stripe } = stripeAt(fake.port)
    const { answer, sent } = await watch(() =>
      stripe.chargeSavedCard!({
        customerRef: 'cus_amounts',
        paymentMethodRef: 'pm_card_visa',
        amountMinor,
        currency,
        idempotencyKey: randomUUID(),
      }),
    )

    expect(posts(sent)).toEqual([])
    expect(answer).toMatchObject({
      status: 'card_refused',
      detail: expect.stringContaining('MGA') as string,
    })
  })

  // Defect: the capture goes ahead at a rounded or unconverted amount.
  it('AC-6: capturing it is capture_failed and sends no capture', async () => {
    const { stripe } = stripeAt(fake.port)
    const unpaid = await heldIntent(2000, 'mga', 'unpaid')
    const { answer, sent } = await watch(() =>
      failureOf(stripe.capturePayment(unpaid, amountMinor)),
    )

    expect(posts(sent)).toEqual([])
    expect(answer).toMatchObject({ code: 'payment.capture_failed' })
  })
})

describe('when the payment cannot be read for its currency', () => {
  /** Every POST the stand-in took. It would accept them all: only the lookup fails. */
  const accepted: string[] = []
  let server: Server
  let port = 0

  beforeAll(async () => {
    server = createServer((req, res) => {
      const path = (req.url ?? '').split('?')[0]!
      const send = (status: number, body: unknown) => {
        res.writeHead(status, {
          'content-type': 'application/json',
          'stripe-should-retry': 'false',
        })
        res.end(JSON.stringify(body))
      }
      req.resume()
      req.on('end', () => {
        if (req.method === 'POST') {
          accepted.push(path)
          send(200, {
            id: 'accepted',
            amount: 500,
            amount_received: 500,
            currency: 'isk',
            status: 'succeeded',
          })
        } else if (path.includes('pi_unknown')) {
          send(404, {
            error: {
              type: 'invalid_request_error',
              code: 'resource_missing',
              message: 'No such payment_intent',
            },
          })
        } else {
          send(500, { error: { type: 'api_error', message: 'Stripe had a problem' } })
        }
      })
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    port = (server.address() as AddressInfo).port
  })

  afterAll(async () => {
    server.closeAllConnections()
    server.close()
    await once(server, 'close')
  })

  // Defect: the adapter goes on with an unconverted amount, or the lookup's error escapes untyped.
  it('AC-7: a refund is refund_rejected for a payment Stripe does not know and refund_unknown for a server error, a capture is capture_failed for both, and neither is sent', async () => {
    const { stripe } = stripeAt(port)
    const codes = {
      refundUnknownPayment: (await failureOf(stripe.refund('pi_unknown', 500, REASON))).code,
      refundServerError: (await failureOf(stripe.refund('pi_down', 500, REASON))).code,
      captureUnknownPayment: (await failureOf(stripe.capturePayment('pi_unknown', 500))).code,
      captureServerError: (await failureOf(stripe.capturePayment('pi_down', 500))).code,
    }

    expect(codes).toEqual({
      refundUnknownPayment: 'payment.refund_rejected',
      refundServerError: 'payment.refund_unknown',
      captureUnknownPayment: 'payment.capture_failed',
      captureServerError: 'payment.capture_failed',
    })
    expect(accepted).toEqual([])
  })
})
