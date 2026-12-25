import fc from 'fast-check'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { PaymentError, type Logger } from '@nymbalhq/types'
import {
  createStripePaymentsAdapter,
  STRIPE_SPT_API_VERSION,
  type StripePaymentsConfig,
} from './index.js'

// The package depends on @nymbalhq/types and never on the kernel, so the kernel's logger is replaced by a silent one.

const { constructorCalls, stripeStubs } = vi.hoisted(() => {
  return {
    constructorCalls: [] as Array<{ key: string; options: Record<string, unknown> }>,
    stripeStubs: {
      paymentIntentsCreate: vi.fn(),
      paymentIntentsRetrieve: vi.fn(),
      paymentIntentsCapture: vi.fn(),
      paymentIntentsCancel: vi.fn(),
      refundsCreate: vi.fn(),
      balanceRetrieve: vi.fn(),
      constructEvent: vi.fn(),
    },
  }
})

vi.mock('stripe', () => {
  class MockStripe {
    paymentIntents = {
      create: stripeStubs.paymentIntentsCreate,
      retrieve: stripeStubs.paymentIntentsRetrieve,
      capture: stripeStubs.paymentIntentsCapture,
      cancel: stripeStubs.paymentIntentsCancel,
    }
    refunds = { create: stripeStubs.refundsCreate }
    balance = { retrieve: stripeStubs.balanceRetrieve }
    webhooks = { constructEvent: stripeStubs.constructEvent }
    constructor(key: string, options: Record<string, unknown>) {
      constructorCalls.push({ key, options })
    }
  }
  return { default: MockStripe }
})

const logger: Logger = {
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => logger,
}

const baseConfig: StripePaymentsConfig = {
  secretKey: 'sk_test_unit',
  webhookSecret: 'whsec_test_unit',
}

function buildAdapter(config: StripePaymentsConfig = baseConfig) {
  return createStripePaymentsAdapter({ logger, config })
}

/** Realistic (partial) Stripe PaymentIntent API response shape. */
function stripeIntentResponse(overrides: Record<string, unknown> = {}) {
  return {
    id: 'pi_unit_1',
    object: 'payment_intent',
    amount: 1000,
    amount_received: 0,
    client_secret: 'pi_unit_1_secret_abc',
    currency: 'gbp',
    status: 'requires_payment_method',
    metadata: {},
    ...overrides,
  }
}

beforeEach(() => {
  constructorCalls.length = 0
  stripeStubs.paymentIntentsCreate.mockReset()
  stripeStubs.paymentIntentsRetrieve.mockReset()
  stripeStubs.paymentIntentsCapture.mockReset()
  stripeStubs.paymentIntentsCancel.mockReset()
  stripeStubs.refundsCreate.mockReset()
  stripeStubs.balanceRetrieve.mockReset()
  stripeStubs.constructEvent.mockReset()
})

describe('createStripePaymentsAdapter — client configuration', () => {
  it('passes host, port and protocol through to the Stripe client when configured', () => {
    buildAdapter({
      ...baseConfig,
      host: '127.0.0.1',
      port: 12111,
      protocol: 'http',
    })
    expect(constructorCalls).toHaveLength(1)
    expect(constructorCalls[0]!.key).toBe('sk_test_unit')
    expect(constructorCalls[0]!.options).toEqual({
      host: '127.0.0.1',
      port: 12111,
      protocol: 'http',
    })
  })

  it('omits host, port and protocol when not configured so production defaults apply', () => {
    buildAdapter()
    expect(constructorCalls).toHaveLength(1)
    expect(constructorCalls[0]!.options).toEqual({})
    expect(constructorCalls[0]!.options).not.toHaveProperty('host')
    expect(constructorCalls[0]!.options).not.toHaveProperty('port')
    expect(constructorCalls[0]!.options).not.toHaveProperty('protocol')
  })

  it('passes apiVersion through when configured and omits it otherwise', () => {
    buildAdapter({ ...baseConfig, apiVersion: '2025-02-24.acacia' })
    buildAdapter()
    expect(constructorCalls[0]!.options).toEqual({ apiVersion: '2025-02-24.acacia' })
    expect(constructorCalls[1]!.options).not.toHaveProperty('apiVersion')
  })

  it('throws PaymentError not_configured when secretKey is missing', () => {
    expect(() => buildAdapter({ ...baseConfig, secretKey: '' })).toThrowError(PaymentError)
    expect(() => buildAdapter({ ...baseConfig, secretKey: '' })).toThrowError(
      expect.objectContaining({ code: 'payment.not_configured' }),
    )
  })

  it('throws PaymentError not_configured when webhookSecret is missing', () => {
    expect(() => buildAdapter({ ...baseConfig, webhookSecret: '' })).toThrowError(PaymentError)
    expect(() => buildAdapter({ ...baseConfig, webhookSecret: '' })).toThrowError(
      expect.objectContaining({ code: 'payment.not_configured' }),
    )
  })

  // Defect: a secret or restricted key pasted as the publishable one is handed to every shopper's browser.
  it('serves the storefront the publishable key it is given, and refuses to start with a secret or restricted key in its place', () => {
    const served = (publishableKey: string) => {
      try {
        return buildAdapter({ ...baseConfig, publishableKey }).client?.()?.options
      } catch (err) {
        return (err as PaymentError).code
      }
    }

    expect(['pk_test_unit', 'sk_test_unit', 'rk_test_unit'].map(served)).toEqual([
      { publishableKey: 'pk_test_unit' },
      'payment.not_configured',
      'payment.not_configured',
    ])
    expect(buildAdapter().client?.()?.options).toEqual({})
  })

  it('declares payments kind, stripe provider and capabilities, saved-card among them, and initialize resolves', async () => {
    const adapter = buildAdapter()
    expect(adapter.kind).toBe('payments')
    expect(adapter.providerName).toBe('stripe')
    expect([...adapter.capabilities()].sort()).toEqual(
      ['capture', 'delegated', 'intent', 'refund', 'saved-card', 'webhook'].sort(),
    )
    await expect(adapter.initialize({})).resolves.toBeUndefined()
  })
})

describe('createStripePaymentsAdapter — payment intents', () => {
  it('createPaymentIntent maps the Stripe response to the canonical PaymentIntent shape', async () => {
    stripeStubs.paymentIntentsCreate.mockResolvedValue(stripeIntentResponse())
    const adapter = buildAdapter()
    const intent = await adapter.createPaymentIntent({
      amountMinor: 1000,
      currency: 'GBP',
      orderRef: 'order-1',
      customerId: 'cust-1',
      metadata: { source: 'unit' },
    })
    expect(intent).toEqual({
      id: 'pi_unit_1',
      clientSecret: 'pi_unit_1_secret_abc',
      amountMinor: 1000,
      currency: 'GBP',
      status: 'requires_payment_method',
    })
    // Stripe expects lowercase currency and minor units on the wire.
    expect(stripeStubs.paymentIntentsCreate).toHaveBeenCalledWith({
      amount: 1000,
      currency: 'gbp',
      automatic_payment_methods: { enabled: true },
      metadata: { source: 'unit', orderRef: 'order-1', customerId: 'cust-1' },
    })
  })

  it('createPaymentIntent property: the minor-unit amount reaches Stripe unchanged and comes back unchanged', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 99_999_999 }),
        fc.constantFrom('GBP', 'USD', 'EUR', 'JPY'),
        async (amountMinor, currency) => {
          stripeStubs.paymentIntentsCreate.mockReset()
          // Stripe echoes the requested amount and currency on the intent it creates.
          stripeStubs.paymentIntentsCreate.mockImplementation(
            async (params: { amount: number; currency: string }) =>
              stripeIntentResponse({ amount: params.amount, currency: params.currency }),
          )
          const intent = await buildAdapter().createPaymentIntent({ amountMinor, currency })
          const sent = stripeStubs.paymentIntentsCreate.mock.calls[0]![0] as {
            amount: number
            currency: string
          }
          expect(sent.amount).toBe(amountMinor)
          expect(sent.currency).toBe(currency.toLowerCase())
          expect(intent.amountMinor).toBe(amountMinor)
          expect(intent.currency).toBe(currency)
        },
      ),
      { numRuns: 50 },
    )
  })

  it('createPaymentIntent omits orderRef/customerId metadata when params are absent', async () => {
    stripeStubs.paymentIntentsCreate.mockResolvedValue(
      stripeIntentResponse({ client_secret: null }),
    )
    const adapter = buildAdapter()
    const intent = await adapter.createPaymentIntent({ amountMinor: 1000, currency: 'GBP' })
    expect(intent.clientSecret).toBe('')
    expect(stripeStubs.paymentIntentsCreate).toHaveBeenCalledWith({
      amount: 1000,
      currency: 'gbp',
      automatic_payment_methods: { enabled: true },
      metadata: {},
    })
  })

  it('createPaymentIntent wraps provider failures in PaymentError intent_failed', async () => {
    const cause = new Error('stripe is down')
    stripeStubs.paymentIntentsCreate.mockRejectedValue(cause)
    const adapter = buildAdapter()
    const error = await adapter
      .createPaymentIntent({ amountMinor: 1000, currency: 'GBP' })
      .then(() => null)
      .catch((err: unknown) => err)
    expect(error).toBeInstanceOf(PaymentError)
    expect((error as PaymentError).code).toBe('payment.intent_failed')
    expect((error as PaymentError).cause).toBe(cause)
  })
})

// AC-13: a delegated token (an ACP Shared Payment Token) is charged server-side in one confirmed PaymentIntent, under
// Stripe's preview API version on that call alone; a checkout without one sends exactly what it sent before.

describe('AC-13: createPaymentIntent with a delegated token', () => {
  it("AC-13: the package exports STRIPE_SPT_API_VERSION, the preview version the token's call needs", () => {
    expect(STRIPE_SPT_API_VERSION).toBe('2026-10-28.preview')
  })

  // Kills: the token sent at the top level or under the GA version; the delegated call not confirmed, or offered
  // redirect methods with no return_url; a normal checkout confirmed server-side or sent under the preview version.
  it('AC-13: property: over amounts, currencies, receipt emails and tokens, the delegated call is the undelegated call plus confirm: true, payment_method_data.shared_payment_granted_token and allow_redirects never, with request options { apiVersion: STRIPE_SPT_API_VERSION }; the undelegated call is one argument, unconfirmed; both answer the intent Stripe returned', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 99_999_999 }),
        fc.constantFrom('GBP', 'USD', 'EUR', 'JPY'),
        fc.option(fc.emailAddress(), { nil: undefined }),
        fc.stringMatching(/^spt_[A-Za-z0-9]{8,24}$/),
        async (amountMinor, currency, receiptEmail, token) => {
          stripeStubs.paymentIntentsCreate.mockReset()
          stripeStubs.paymentIntentsCreate.mockImplementation(
            async (params: { amount: number; currency: string; confirm?: boolean }) =>
              stripeIntentResponse({
                amount: params.amount,
                currency: params.currency,
                status: params.confirm === true ? 'succeeded' : 'requires_payment_method',
              }),
          )
          const adapter = buildAdapter()
          const base = {
            amountMinor,
            currency,
            orderRef: 'order-ac13',
            metadata: { orderId: 'order-ac13' },
            ...(receiptEmail !== undefined && { receiptEmail }),
          }

          const plain = await adapter.createPaymentIntent(base)
          const delegated = await adapter.createPaymentIntent({ ...base, delegatedToken: token })
          const [plainCall, delegatedCall] = stripeStubs.paymentIntentsCreate.mock.calls as Array<
            [Record<string, unknown>, Record<string, unknown>?]
          >

          expect(plainCall).toHaveLength(1)
          expect(plainCall![0]).not.toHaveProperty('confirm')
          expect(delegatedCall).toEqual([
            {
              ...plainCall![0],
              confirm: true,
              payment_method_data: { shared_payment_granted_token: token },
              automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
            },
            { apiVersion: '2026-10-28.preview' },
          ])
          expect(delegatedCall![0]['amount']).toBe(amountMinor)
          expect(delegatedCall![0]['currency']).toBe(currency.toLowerCase())
          expect(JSON.stringify(delegatedCall![0]).split(token)).toHaveLength(2)
          expect({ plain: plain.status, delegated: delegated.status }).toEqual({
            plain: 'requires_payment_method',
            delegated: 'succeeded',
          })
          expect(delegated.amountMinor).toBe(amountMinor)
        },
      ),
      { numRuns: 50 },
    )
  })

  // Kills: a declined token read as anything but a failed intent.
  it("AC-13: a delegated create that Stripe rejects (a card decline) on the confirmed charge still throws PaymentError intent_failed carrying Stripe's error", async () => {
    const decline = Object.assign(new Error('Your card was declined.'), {
      type: 'StripeCardError',
      code: 'card_declined',
    })
    stripeStubs.paymentIntentsCreate.mockRejectedValue(decline)

    const error = await buildAdapter()
      .createPaymentIntent({ amountMinor: 1000, currency: 'USD', delegatedToken: 'spt_declined' })
      .then(() => null)
      .catch((err: unknown) => err)

    expect(error).toBeInstanceOf(PaymentError)
    expect((error as PaymentError).code).toBe('payment.intent_failed')
    expect((error as PaymentError).cause).toBe(decline)
    // The decline came from the confirmed charge of that token, not from an unconfirmed intent.
    expect(stripeStubs.paymentIntentsCreate.mock.calls[0]).toEqual([
      expect.objectContaining({
        confirm: true,
        payment_method_data: { shared_payment_granted_token: 'spt_declined' },
      }),
      { apiVersion: STRIPE_SPT_API_VERSION },
    ])
  })
})

describe('createStripePaymentsAdapter — capture', () => {
  it('capturePayment maps amount_received, currency and status', async () => {
    stripeStubs.paymentIntentsCapture.mockResolvedValue(
      stripeIntentResponse({ amount_received: 750, status: 'succeeded' }),
    )
    stripeStubs.paymentIntentsRetrieve.mockResolvedValue(stripeIntentResponse())
    const adapter = buildAdapter()
    const capture = await adapter.capturePayment('pi_unit_1', 750)
    expect(capture).toEqual({
      paymentId: 'pi_unit_1',
      capturedAmountMinor: 750,
      currency: 'GBP',
      status: 'succeeded',
    })
    expect(stripeStubs.paymentIntentsCapture).toHaveBeenCalledWith('pi_unit_1', {
      amount_to_capture: 750,
    })
  })

  it('capturePayment falls back to amount when amount_received is missing and sends no amount_to_capture', async () => {
    stripeStubs.paymentIntentsCapture.mockResolvedValue(
      stripeIntentResponse({ amount_received: null, status: 'succeeded' }),
    )
    const adapter = buildAdapter()
    const capture = await adapter.capturePayment('pi_unit_1')
    expect(capture.capturedAmountMinor).toBe(1000)
    expect(stripeStubs.paymentIntentsCapture).toHaveBeenCalledWith('pi_unit_1', {})
  })

  it('capturePayment wraps provider failures in PaymentError capture_failed', async () => {
    stripeStubs.paymentIntentsCapture.mockRejectedValue(new Error('no such intent'))
    const adapter = buildAdapter()
    const error = await adapter
      .capturePayment('pi_missing')
      .then(() => null)
      .catch((err: unknown) => err)
    expect(error).toBeInstanceOf(PaymentError)
    expect((error as PaymentError).code).toBe('payment.capture_failed')
  })
})

describe('createStripePaymentsAdapter — cancelling', () => {
  // Defect: a cancel Stripe refused is reported as done, so the order is closed while the payment can still be, or
  // already was, taken.
  it('a cancel Stripe refuses is done only when the payment is already cancelled; any other status, or none to be read, is cancel_refused', async () => {
    const outcomeWhen = async (status: string | undefined) => {
      stripeStubs.paymentIntentsCancel.mockRejectedValue(new Error('cannot cancel'))
      if (status === undefined) {
        stripeStubs.paymentIntentsRetrieve.mockRejectedValue(new Error('unreachable'))
      } else {
        stripeStubs.paymentIntentsRetrieve.mockResolvedValue(stripeIntentResponse({ status }))
      }
      return buildAdapter()
        .cancelPaymentIntent('pi_unit_1')
        .then(
          () => 'cancelled',
          (err: PaymentError) => err.code,
        )
    }

    expect(await outcomeWhen('canceled')).toBe('cancelled')
    for (const status of ['succeeded', 'processing', 'requires_capture', undefined]) {
      expect(await outcomeWhen(status), String(status)).toBe('payment.cancel_refused')
    }
  })
})

describe('createStripePaymentsAdapter — refunds', () => {
  it('refund maps the Stripe refund response to the canonical Refund shape', async () => {
    stripeStubs.refundsCreate.mockResolvedValue({
      id: 're_unit_1',
      object: 'refund',
      amount: 400,
      currency: 'gbp',
      reason: 'requested_by_customer',
      status: 'succeeded',
    })
    const adapter = buildAdapter()
    const refund = await adapter.refund('pi_unit_1', 400, 'requested_by_customer', {
      currency: 'GBP',
    })
    expect(refund).toEqual({
      refundId: 're_unit_1',
      paymentId: 'pi_unit_1',
      amountMinor: 400,
      currency: 'GBP',
      reason: 'requested_by_customer',
      status: 'succeeded',
    })
    expect(stripeStubs.refundsCreate).toHaveBeenCalledWith({
      payment_intent: 'pi_unit_1',
      amount: 400,
      reason: 'requested_by_customer',
    })
  })

  it('refund defaults reason to null and status to pending, omitting optional request params', async () => {
    stripeStubs.refundsCreate.mockResolvedValue({
      id: 're_unit_2',
      object: 'refund',
      amount: 1000,
      currency: 'gbp',
      reason: null,
      status: null,
    })
    const adapter = buildAdapter()
    const refund = await adapter.refund('pi_unit_1')
    expect(refund.reason).toBeNull()
    expect(refund.status).toBe('pending')
    expect(stripeStubs.refundsCreate).toHaveBeenCalledWith({ payment_intent: 'pi_unit_1' })
  })
})

describe('createStripePaymentsAdapter — status and health', () => {
  it('getPaymentStatus passes Stripe statuses through and maps canceled to cancelled', async () => {
    const adapter = buildAdapter()
    stripeStubs.paymentIntentsRetrieve.mockResolvedValueOnce(
      stripeIntentResponse({ status: 'succeeded' }),
    )
    await expect(adapter.getPaymentStatus('pi_unit_1')).resolves.toBe('succeeded')
    stripeStubs.paymentIntentsRetrieve.mockResolvedValueOnce(
      stripeIntentResponse({ status: 'canceled' }),
    )
    await expect(adapter.getPaymentStatus('pi_unit_1')).resolves.toBe('cancelled')
  })

  it('getPaymentStatus maps unknown provider statuses to failed', async () => {
    stripeStubs.paymentIntentsRetrieve.mockResolvedValue(
      stripeIntentResponse({ status: 'some_future_status' }),
    )
    const adapter = buildAdapter()
    await expect(adapter.getPaymentStatus('pi_unit_1')).resolves.toBe('failed')
  })

  it('healthCheck reports healthy when balance retrieval succeeds', async () => {
    stripeStubs.balanceRetrieve.mockResolvedValue({ object: 'balance', livemode: false })
    const adapter = buildAdapter()
    await expect(adapter.healthCheck()).resolves.toEqual({ status: 'healthy' })
  })

  it('healthCheck reports down with the error detail when balance retrieval fails', async () => {
    stripeStubs.balanceRetrieve.mockRejectedValue(new Error('connection refused'))
    const adapter = buildAdapter()
    await expect(adapter.healthCheck()).resolves.toEqual({
      status: 'down',
      detail: 'connection refused',
    })
  })

  it('healthCheck stringifies non-Error failures in the detail', async () => {
    stripeStubs.balanceRetrieve.mockRejectedValue('boom')
    const adapter = buildAdapter()
    await expect(adapter.healthCheck()).resolves.toEqual({ status: 'down', detail: 'boom' })
  })
})

describe('createStripePaymentsAdapter — webhooks', () => {
  it('maps payment_intent.succeeded to payment.captured with normalised currency', async () => {
    stripeStubs.constructEvent.mockReturnValue({
      id: 'evt_unit_1',
      type: 'payment_intent.succeeded',
      data: {
        object: stripeIntentResponse({ amount_received: 1000, status: 'succeeded' }),
      },
    })
    const adapter = buildAdapter()
    const result = await adapter.parseWebhook('{"id":"evt_unit_1"}', 't=1,v1=sig')
    expect(result.verified).toBe(true)
    expect(result.eventId).toBe('evt_unit_1')
    expect(result.kind).toBe('payment.captured')
    expect(result.paymentIntentId).toBe('pi_unit_1')
    expect(result.amountMinor).toBe(1000)
    expect(result.currency).toBe('GBP')
    expect(stripeStubs.constructEvent).toHaveBeenCalledWith(
      '{"id":"evt_unit_1"}',
      't=1,v1=sig',
      'whsec_test_unit',
    )
  })

  it('falls back to amount when amount_received is missing on payment_intent.succeeded', async () => {
    stripeStubs.constructEvent.mockReturnValue({
      id: 'evt_unit_2',
      type: 'payment_intent.succeeded',
      data: { object: stripeIntentResponse({ amount_received: null, status: 'succeeded' }) },
    })
    const adapter = buildAdapter()
    const result = await adapter.parseWebhook('{}', 't=1,v1=sig')
    expect(result.amountMinor).toBe(1000)
  })

  it('maps payment_intent.payment_failed to payment.failed with the provider reason', async () => {
    stripeStubs.constructEvent.mockReturnValue({
      id: 'evt_unit_3',
      type: 'payment_intent.payment_failed',
      data: {
        object: stripeIntentResponse({
          status: 'requires_payment_method',
          last_payment_error: { message: 'Your card was declined.' },
        }),
      },
    })
    const adapter = buildAdapter()
    const result = await adapter.parseWebhook('{}', 't=1,v1=sig')
    expect(result.kind).toBe('payment.failed')
    expect(result.paymentIntentId).toBe('pi_unit_1')
    expect(result.reason).toBe('Your card was declined.')
  })

  it('defaults the failure reason when Stripe provides no last_payment_error', async () => {
    stripeStubs.constructEvent.mockReturnValue({
      id: 'evt_unit_4',
      type: 'payment_intent.payment_failed',
      data: { object: stripeIntentResponse({ last_payment_error: null }) },
    })
    const adapter = buildAdapter()
    const result = await adapter.parseWebhook('{}', 't=1,v1=sig')
    expect(result.kind).toBe('payment.failed')
    expect(result.reason).toBe('payment failed')
  })

  it('maps charge.refunded to payment.refunded resolving string and object payment_intent refs', async () => {
    const adapter = buildAdapter()
    stripeStubs.constructEvent.mockReturnValueOnce({
      id: 'evt_unit_5',
      type: 'charge.refunded',
      data: {
        object: {
          id: 'ch_unit_1',
          object: 'charge',
          payment_intent: 'pi_unit_1',
          amount_refunded: 250,
          currency: 'gbp',
        },
      },
    })
    const fromString = await adapter.parseWebhook('{}', 't=1,v1=sig')
    expect(fromString.kind).toBe('payment.refunded')
    expect(fromString.paymentIntentId).toBe('pi_unit_1')
    expect(fromString.amountMinor).toBe(250)
    expect(fromString.currency).toBe('GBP')

    stripeStubs.constructEvent.mockReturnValueOnce({
      id: 'evt_unit_6',
      type: 'charge.refunded',
      data: {
        object: {
          id: 'ch_unit_2',
          object: 'charge',
          payment_intent: { id: 'pi_unit_2' },
          amount_refunded: 100,
          currency: 'gbp',
        },
      },
    })
    const fromObject = await adapter.parseWebhook('{}', 't=1,v1=sig')
    expect(fromObject.paymentIntentId).toBe('pi_unit_2')
  })

  it('returns kind ignored for unhandled event types', async () => {
    stripeStubs.constructEvent.mockReturnValue({
      id: 'evt_unit_7',
      type: 'customer.created',
      data: { object: { id: 'cus_unit_1', object: 'customer' } },
    })
    const adapter = buildAdapter()
    const result = await adapter.parseWebhook('{}', 't=1,v1=sig')
    expect(result).toEqual({ verified: true, eventId: 'evt_unit_7', kind: 'ignored' })
  })

  it('throws PaymentError webhook_invalid when signature verification fails', async () => {
    stripeStubs.constructEvent.mockImplementation(() => {
      throw new Error('No signatures found matching the expected signature for payload')
    })
    const adapter = buildAdapter()
    const forged = JSON.stringify({
      id: 'evt_forged',
      type: 'payment_intent.succeeded',
      data: { object: { id: 'pi_1', amount: 2599, amount_received: 2599, currency: 'gbp' } },
    })
    const error = await adapter
      .parseWebhook(forged, 't=1,v1=bad')
      .then(() => null)
      .catch((err: unknown) => err)
    expect(error).toBeInstanceOf(PaymentError)
    expect((error as PaymentError).code).toBe('payment.webhook_invalid')
  })
})
