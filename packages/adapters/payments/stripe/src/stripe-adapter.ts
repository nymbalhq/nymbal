import Stripe from 'stripe'
import {
  EVT_PAYMENT_CAPTURED,
  EVT_PAYMENT_FAILED,
  EVT_PAYMENT_REFUNDED,
  PaymentError,
  currencyExponent,
  type Logger,
  type PaymentCapture,
  type PaymentIntent,
  type PaymentIntentParams,
  type PaymentStatus,
  type PaymentsAdapter,
  type ProviderRefund,
  type Refund,
  type SavedCardCharge,
  type SavedCardOutcome,
  type WebhookResult,
} from '@nymbalhq/types'
import { fromStripeAmount, toStripeAmount } from './stripe-amount.js'

export interface StripePaymentsConfig {
  secretKey: string
  webhookSecret: string
  /** The public key the storefront's Stripe.js uses; served by GET /api/capabilities. */
  publishableKey?: string
  apiVersion?: string
  /** Override the Stripe API host (for stripe-mock style test servers). Omit in production. */
  host?: string
  /** Override the Stripe API port. Only used together with `host`. */
  port?: number
  /** Override the Stripe API protocol. Defaults to https when omitted. */
  protocol?: 'http' | 'https'
}

/**
 * The Stripe API version a Shared Payment Token is charged under: SPTs exist only in preview versions, so this call
 * alone sends it, and every other call keeps the client's version.
 */
export const STRIPE_SPT_API_VERSION = '2026-10-28.preview'

/**
 * stripe-node 17 predates SPTs: `payment_method_data` carrying only the token, which its type (requiring `type`) does
 * not describe.
 */
function delegatedPaymentMethod(token: string): Stripe.PaymentIntentCreateParams.PaymentMethodData {
  return {
    shared_payment_granted_token: token,
  } as unknown as Stripe.PaymentIntentCreateParams.PaymentMethodData
}

/**
 * Stripe returns lowercase ISO currency codes (e.g. "gbp"); Nymbal's canonical
 * currency format is uppercase ISO 4217 (e.g. "GBP") everywhere else in the
 * domain, so adapter results are normalised on the way out.
 */
function toIsoCurrency(currency: string): string {
  return currency.toUpperCase()
}

function mapStatus(status: Stripe.PaymentIntent.Status): PaymentStatus {
  switch (status) {
    case 'requires_payment_method':
    case 'requires_confirmation':
    case 'requires_action':
    case 'processing':
    case 'requires_capture':
    case 'succeeded':
    case 'canceled':
      return status === 'canceled' ? 'cancelled' : (status as PaymentStatus)
    default:
      return 'failed'
  }
}

function refundStatus(status: string | null): Refund['status'] {
  if (status === 'succeeded') return 'succeeded'
  if (status === 'failed' || status === 'canceled') return 'failed'
  return 'pending'
}

/** Where a refund's idempotency key is kept on Stripe's record: Stripe's list cannot return the key itself. */
const REFUND_KEY_METADATA = 'nymbal_refund_key'

function toRefund(refund: Stripe.Refund, paymentId: string): Refund {
  return {
    refundId: refund.id,
    paymentId,
    amountMinor: fromStripeAmount(refund.amount, refund.currency),
    currency: toIsoCurrency(refund.currency),
    reason: refund.reason ?? null,
    status: refundStatus(refund.status),
  }
}

/**
 * Stripe refused the refund outright (a card error, an invalid request): no money moved. Anything else (an API error,
 * a timeout, a dropped connection) leaves the outcome unknown.
 */
function isDefiniteRefusal(err: unknown): boolean {
  const e = err as { rawType?: unknown; statusCode?: unknown } | null
  // A refused key (401, 403) says nothing about the refund, though its body's type is invalid_request_error: the
  // status decides first, as it does in stripe-node.
  if (e?.statusCode === 401 || e?.statusCode === 403) return false
  // The API's error type (`raw.type`), which does not depend on the SDK's class names.
  return e?.rawType === 'card_error' || e?.rawType === 'invalid_request_error'
}

function refundFailure(err: unknown): PaymentError {
  if (isDefiniteRefusal(err)) {
    return new PaymentError('refund_rejected', 'Stripe refused the refund', { cause: err })
  }
  return new PaymentError('refund_unknown', 'Stripe refund outcome unknown', { cause: err })
}

/** Why an amount Stripe cannot take exactly (an ariary amount with cents) is refused rather than rounded. */
function notPayable(amountMinor: number, currency: string): string {
  const code = toIsoCurrency(currency)
  const digits = currencyExponent(code)
  return `Stripe takes ${code} in whole units only, so ${code} ${(amountMinor / 10 ** digits).toFixed(digits)} cannot be sent`
}

/**
 * The metadata key that marks a heartbeat's card charge: its webhooks are no order's payment. Only the secret key can
 * set an intent's metadata, and the webhook is signed.
 */
const HEARTBEAT_METADATA = 'nymbal_heartbeat'

/** A saved-card charge Stripe refused or never answered, told apart by who has to act. */
function savedCardFailure(err: unknown): SavedCardOutcome {
  const e = err as {
    statusCode?: unknown
    rawType?: unknown
    code?: unknown
    decline_code?: unknown
    message?: unknown
  } | null
  const message = typeof e?.message === 'string' ? e.message : String(err)
  const status = typeof e?.statusCode === 'number' ? e.statusCode : undefined
  if (status === 401 || status === 403) return { status: 'key_refused', detail: message }
  if (e?.rawType === 'card_error') {
    const codes = [e.code, e.decline_code].filter((c): c is string => typeof c === 'string')
    return { status: 'card_refused', detail: [...codes, message].join(': ') }
  }
  // A detached payment method or a wrong customer: the card's set-up needs the merchant, not Stripe. A rate limit (429)
  // is Stripe not taking the request now, so it falls through to an outage.
  if (status !== undefined && status >= 400 && status < 500 && status !== 429) {
    return { status: 'card_refused', detail: message }
  }
  return { status: 'provider_unreachable', detail: message }
}

function toIntent(intent: Stripe.PaymentIntent): PaymentIntent {
  return {
    id: intent.id,
    clientSecret: intent.client_secret ?? '',
    amountMinor: fromStripeAmount(intent.amount, intent.currency),
    currency: toIsoCurrency(intent.currency),
    status: mapStatus(intent.status),
  }
}

export function createStripePaymentsAdapter(deps: {
  logger: Logger
  config: StripePaymentsConfig
}): PaymentsAdapter {
  const { logger } = deps
  const cfg = deps.config
  if (!cfg.secretKey) throw new PaymentError('not_configured', 'Stripe secretKey missing')
  if (!cfg.webhookSecret) throw new PaymentError('not_configured', 'Stripe webhookSecret missing')
  // The publishable key is served to every shopper: a secret or restricted key pasted there must never be.
  if (cfg.publishableKey !== undefined && /^(sk|rk)_/.test(cfg.publishableKey)) {
    throw new PaymentError(
      'not_configured',
      'Stripe publishableKey holds a secret key; use the pk_ key',
    )
  }
  const stripeClient = new Stripe(cfg.secretKey, {
    ...(cfg.apiVersion !== undefined && {
      apiVersion: cfg.apiVersion as Stripe.LatestApiVersion,
    }),
    ...(cfg.host !== undefined && { host: cfg.host }),
    ...(cfg.port !== undefined && { port: cfg.port }),
    ...(cfg.protocol !== undefined && { protocol: cfg.protocol }),
  })
  return {
    kind: 'payments',
    providerName: 'stripe',
    capabilities: () => ['intent', 'capture', 'refund', 'webhook', 'delegated', 'saved-card'],
    // Without a key the storefront's stripe driver reports it cannot mount, which keeps Place Order disabled.
    client: () => ({
      driver: 'stripe',
      options: cfg.publishableKey ? { publishableKey: cfg.publishableKey } : {},
    }),
    producesEvents: [EVT_PAYMENT_CAPTURED, EVT_PAYMENT_FAILED, EVT_PAYMENT_REFUNDED],
    consumesEvents: [],
    async initialize() {
      // no-op: Stripe client already constructed
    },
    async healthCheck() {
      try {
        await stripeClient.balance.retrieve()
        return { status: 'healthy' }
      } catch (err) {
        return {
          status: 'down',
          detail: err instanceof Error ? err.message : String(err),
        }
      }
    },
    async createPaymentIntent(params: PaymentIntentParams): Promise<PaymentIntent> {
      const amount = toStripeAmount(params.amountMinor, params.currency)
      if (amount === null) {
        const message = notPayable(params.amountMinor, params.currency)
        // The kernel logs nothing for a failed create, so without this only the shopper would see why.
        logger.error({ currency: params.currency, amountMinor: params.amountMinor }, message)
        throw new PaymentError('intent_failed', message)
      }
      try {
        const create: Stripe.PaymentIntentCreateParams = {
          amount,
          currency: params.currency.toLowerCase(),
          automatic_payment_methods: { enabled: true },
          ...(params.receiptEmail !== undefined && { receipt_email: params.receiptEmail }),
          metadata: {
            ...(params.metadata ?? {}),
            ...(params.orderRef !== undefined ? { orderRef: params.orderRef } : {}),
            ...(params.customerId !== undefined ? { customerId: params.customerId } : {}),
          },
        }
        const token = params.delegatedToken
        if (token === undefined) return toIntent(await stripeClient.paymentIntents.create(create))
        // Confirmed server-side with no return_url, so a method that redirects the buyer cannot be offered.
        const intent = await stripeClient.paymentIntents.create(
          {
            ...create,
            confirm: true,
            payment_method_data: delegatedPaymentMethod(token),
            automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
          },
          { apiVersion: STRIPE_SPT_API_VERSION },
        )
        return toIntent(intent)
      } catch (err) {
        throw new PaymentError('intent_failed', 'Stripe createPaymentIntent failed', { cause: err })
      }
    },
    async chargeSavedCard(charge: SavedCardCharge): Promise<SavedCardOutcome> {
      const amount = toStripeAmount(charge.amountMinor, charge.currency)
      if (amount === null) {
        return { status: 'card_refused', detail: notPayable(charge.amountMinor, charge.currency) }
      }
      let intent: Stripe.PaymentIntent
      try {
        intent = await stripeClient.paymentIntents.create(
          {
            amount,
            currency: charge.currency.toLowerCase(),
            customer: charge.customerRef,
            payment_method: charge.paymentMethodRef,
            confirm: true,
            off_session: true,
            automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
            metadata: { ...(charge.metadata ?? {}), [HEARTBEAT_METADATA]: 'card' },
          },
          { idempotencyKey: charge.idempotencyKey },
        )
      } catch (err) {
        return savedCardFailure(err)
      }
      if (intent.status === 'succeeded') {
        return {
          status: 'captured',
          paymentId: intent.id,
          amountMinor: fromStripeAmount(intent.amount_received ?? intent.amount, intent.currency),
          currency: toIsoCurrency(intent.currency),
        }
      }
      if (intent.status === 'processing') {
        return {
          status: 'provider_unreachable',
          paymentId: intent.id,
          detail: `payment ${intent.id} still processing: refund it in the provider's dashboard once it settles`,
        }
      }
      const why = intent.last_payment_error?.message
      return {
        status: 'card_refused',
        detail: `payment ${intent.id} is ${intent.status}${why !== undefined ? `: ${why}` : ''}`,
      }
    },
    async capturePayment(intentId, amountMinor): Promise<PaymentCapture> {
      let amount: number | undefined
      if (amountMinor !== undefined) {
        // The port gives a capture no currency: a part is converted by the intent's own.
        let currency: string
        try {
          currency = (await stripeClient.paymentIntents.retrieve(intentId)).currency
        } catch (err) {
          throw new PaymentError('capture_failed', 'Stripe capturePayment failed', { cause: err })
        }
        const converted = toStripeAmount(amountMinor, currency)
        if (converted === null)
          throw new PaymentError('capture_failed', notPayable(amountMinor, currency))
        amount = converted
      }
      try {
        const captured = await stripeClient.paymentIntents.capture(intentId, {
          ...(amount !== undefined && { amount_to_capture: amount }),
        })
        return {
          paymentId: captured.id,
          capturedAmountMinor: fromStripeAmount(
            captured.amount_received ?? captured.amount,
            captured.currency,
          ),
          currency: toIsoCurrency(captured.currency),
          status: mapStatus(captured.status),
        }
      } catch (err) {
        throw new PaymentError('capture_failed', 'Stripe capturePayment failed', { cause: err })
      }
    },
    async refund(paymentId, amountMinor, reason, opts): Promise<Refund> {
      const key = opts?.idempotencyKey
      let amount: number | undefined
      if (amountMinor !== undefined) {
        let currency: string
        try {
          currency =
            opts?.currency ?? (await stripeClient.paymentIntents.retrieve(paymentId)).currency
        } catch (err) {
          throw refundFailure(err)
        }
        const converted = toStripeAmount(amountMinor, currency)
        // No money moved, so the refund is refused for good rather than left unknown.
        if (converted === null)
          throw new PaymentError('refund_rejected', notPayable(amountMinor, currency))
        amount = converted
      }
      const params: Stripe.RefundCreateParams = {
        payment_intent: paymentId,
        ...(amount !== undefined && { amount }),
        ...(reason !== undefined && { reason: reason as Stripe.RefundCreateParams.Reason }),
        ...(key !== undefined && { metadata: { [REFUND_KEY_METADATA]: key } }),
      }
      try {
        const refund =
          key === undefined
            ? await stripeClient.refunds.create(params)
            : await stripeClient.refunds.create(params, { idempotencyKey: key })
        return toRefund(refund, paymentId)
      } catch (err) {
        throw refundFailure(err)
      }
    },
    async listRefunds(paymentId): Promise<ProviderRefund[]> {
      try {
        const newestFirst: ProviderRefund[] = []
        for await (const refund of stripeClient.refunds.list({
          payment_intent: paymentId,
          limit: 100,
        })) {
          newestFirst.push({
            ...toRefund(refund, paymentId),
            idempotencyKey: refund.metadata?.[REFUND_KEY_METADATA] ?? null,
          })
        }
        return newestFirst.reverse()
      } catch (err) {
        throw new PaymentError('refund_lookup_failed', 'Stripe listRefunds failed', { cause: err })
      }
    },
    async getPaymentStatus(intentId): Promise<PaymentStatus> {
      const intent = await stripeClient.paymentIntents.retrieve(intentId)
      return mapStatus(intent.status)
    },
    async getPaymentIntent(intentId): Promise<PaymentIntent> {
      try {
        return toIntent(await stripeClient.paymentIntents.retrieve(intentId))
      } catch (err) {
        throw new PaymentError('intent_failed', 'Stripe getPaymentIntent failed', { cause: err })
      }
    },
    async cancelPaymentIntent(intentId): Promise<void> {
      try {
        await stripeClient.paymentIntents.cancel(intentId)
      } catch (err) {
        // A cancel that lost a race with an earlier one of ours is done; anything else (processing, captured) stays.
        const status = await stripeClient.paymentIntents
          .retrieve(intentId)
          .then((intent) => intent.status)
          .catch(() => undefined)
        if (status === 'canceled') return
        throw new PaymentError('cancel_refused', `Stripe would not cancel ${intentId}`, {
          cause: err,
        })
      }
    },
    async parseWebhook(rawBody, signature): Promise<WebhookResult> {
      let event: Stripe.Event
      try {
        event = stripeClient.webhooks.constructEvent(rawBody, signature, cfg.webhookSecret)
      } catch (err) {
        throw new PaymentError('webhook_invalid', 'Stripe webhook signature invalid', {
          cause: err,
        })
      }
      const baseResult = { verified: true, eventId: event.id } as const
      const marked = (event.data.object as { metadata?: Record<string, string> | null }).metadata
      if (marked?.[HEARTBEAT_METADATA] !== undefined) {
        logger.debug({ type: event.type }, 'stripe webhook of a heartbeat charge ignored')
        return { ...baseResult, kind: 'ignored' }
      }
      switch (event.type) {
        case 'payment_intent.succeeded': {
          const intent = event.data.object as Stripe.PaymentIntent
          return {
            ...baseResult,
            kind: 'payment.captured',
            paymentIntentId: intent.id,
            amountMinor: fromStripeAmount(intent.amount_received ?? intent.amount, intent.currency),
            currency: toIsoCurrency(intent.currency),
            raw: { ...intent } as unknown as Record<string, unknown>,
          }
        }
        case 'payment_intent.payment_failed': {
          const intent = event.data.object as Stripe.PaymentIntent
          return {
            ...baseResult,
            kind: 'payment.failed',
            paymentIntentId: intent.id,
            reason: intent.last_payment_error?.message ?? 'payment failed',
          }
        }
        case 'charge.refunded': {
          const charge = event.data.object as Stripe.Charge
          const pi =
            typeof charge.payment_intent === 'string'
              ? charge.payment_intent
              : charge.payment_intent?.id
          return {
            ...baseResult,
            kind: 'payment.refunded',
            ...(pi !== undefined && { paymentIntentId: pi }),
            amountMinor: fromStripeAmount(charge.amount_refunded, charge.currency),
            currency: toIsoCurrency(charge.currency),
          }
        }
        default:
          logger.debug({ type: event.type }, 'stripe webhook ignored')
          return { ...baseResult, kind: 'ignored' }
      }
    },
  }
}
