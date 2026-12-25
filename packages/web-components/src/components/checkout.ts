import '@nymbalhq/sdk/ns/cart'
import '@nymbalhq/sdk/ns/checkout'
import { css, html, nothing } from 'lit'
import type { PaymentConfirmation, PaymentConfirmContext } from '@nymbalhq/sdk'
import type { Address, CartItem, CheckoutQuote } from '@nymbalhq/types'
import { baseStyles, NymbalElement, propertiesOf, type ElementSchema } from '../base-element.js'
import { renderField } from '../form-element.js'
import { formatPrice } from '../format.js'
import { shownCart } from '../cart-projection.js'
import { CODE_PARTS, codeStyles, DiscountCodes } from '../discount-codes.js'
import { buttonStyles, fieldStyles } from '../view-styles.js'
import { NymbalAddressForm } from './address-form.js'
import type { NymbalPaymentElement } from './payment-element.js'

const SCHEMA: ElementSchema = {
  tag: 'nymbal-checkout',
  reactName: 'Checkout',
  attributes: [
    // The cart a server read (cart-projection.ts), shown in the summary until the cart store settles.
    { name: 'cart', prop: 'cart', type: 'json' },
    // Where a shopper whose session ended signs in again, coming back to the checkout.
    { name: 'sign-in-href', prop: 'signInHref', type: 'string' },
  ],
  events: [
    {
      name: 'nymbal:checkout:placed',
      prop: 'onPlaced',
      detail: '{ orderNumber: string; orderKey?: string }',
    },
  ],
  parts: [
    'layout',
    'main',
    'title',
    'steps',
    'step',
    'step-active',
    'step-done',
    'step-divider',
    'step-divider-done',
    'error',
    'section',
    'form',
    'section-title',
    'field',
    'label',
    'input',
    'billing-same',
    'billing',
    'billing-title',
    'shipping-options',
    'shipping-option',
    'payment',
    'actions',
    'back',
    'submit',
    'terms',
    'summary',
    'summary-title',
    'items',
    'item',
    'item-name',
    'item-variant',
    'item-qty',
    'item-price',
    'summary-row',
    'subtotal',
    'total',
    ...CODE_PARTS,
  ],
  slots: [
    'payment',
    'title',
    'contact-continue-label',
    'shipping-continue-label',
    'place-order-label',
    'terms',
    'summary-title',
  ],
  children: true,
}

const STEPS = ['contact', 'shipping', 'payment'] as const
type Step = (typeof STEPS)[number]
const STEP_LABELS: Record<Step, string> = {
  contact: 'Contact',
  shipping: 'Shipping',
  payment: 'Payment',
}

/** Outlasts the 500 ms an OS allows between the two clicks of a double click. */
const STEP_HEIGHT_HOLD_MS = 600
const PAYMENT_FAILED = 'Payment failed. Please try again.'
const SESSION_EXPIRED = 'Your session has expired. Sign in again to place your order.'
const SIGN_IN_HREF = '/account/login?redirect=%2Fcheckout'
/** The refusals of a customer's order request whose token is gone: sent again, it would place a guest order. */
const SESSION_ENDED = new Set(['auth.token_invalid', 'auth.token_expired'])
const NO_SHIPPING = "We don't deliver to this address."
const TOTAL_UNAVAILABLE = "We couldn't work out your total just now. Please try again."
const TOTAL_CHANGED = 'The total has changed. Please check it and place your order again.'
/** Refusals at Place Order after which the store has quoted again: the summary shows the new total. */
const TOTAL_MOVED = new Set(['checkout.total_changed', 'checkout.shipping_option_unavailable'])

/**
 * No payment element, or one never upgraded: nothing on the page can take a payment that needs it. A payments adapter
 * with no client half is the payment element's own answer, not this one.
 */
const NO_PAYMENT_ELEMENT: PaymentConfirmation = {
  ok: false,
  error: 'Payment could not be taken on this page. Please reload and try again.',
}

const priceOrFree = (amountMinor: number, currency: string): string =>
  amountMinor === 0 ? 'Free' : formatPrice(amountMinor, currency)

/**
 * The checkout: contact, shipping, then payment with billing, beside the order summary. It drives the SDK's checkout
 * store, and on an order dispatches `nymbal:checkout:placed`; the page navigates. The payment element is the page's
 * light-DOM child in the `payment` slot, so the payment driver's UI shares the document tree and is mounted once.
 */
export class NymbalCheckout extends NymbalElement {
  static override schema = SCHEMA
  static uses = [NymbalAddressForm]
  static override properties = propertiesOf(SCHEMA)
  static override styles = [
    baseStyles,
    buttonStyles,
    fieldStyles,
    codeStyles,
    css`
      [hidden] {
        display: none !important;
      }
      [part~='layout'] {
        display: grid;
        grid-template-columns: 1fr;
        gap: var(--nymbal-spacing-xl, 2rem);
      }
      @media (min-width: 769px) {
        [part~='layout'] {
          grid-template-columns: 1fr 380px;
          align-items: start;
        }
      }
      [part~='title'] {
        margin: 0 0 var(--nymbal-spacing-md, 1rem);
        font-size: 1.75rem;
        font-weight: var(--nymbal-font-weight-bold, 700);
      }
      [part~='steps'] {
        display: flex;
        align-items: center;
        justify-content: center;
        margin-bottom: var(--nymbal-spacing-xl, 2rem);
        padding: var(--nymbal-spacing-md, 1rem) 0;
        counter-reset: step;
      }
      [part~='step'] {
        display: flex;
        align-items: center;
        gap: var(--nymbal-spacing-sm, 0.5rem);
        font-size: var(--nymbal-font-size-sm, 0.875rem);
        color: var(--nymbal-color-text-muted, #71717a);
        white-space: nowrap;
      }
      [part~='step']::before {
        counter-increment: step;
        content: counter(step);
        display: flex;
        align-items: center;
        justify-content: center;
        width: 28px;
        height: 28px;
        flex-shrink: 0;
        border: 2px solid var(--nymbal-color-border, #e4e4e7);
        border-radius: var(--nymbal-radius-full, 9999px);
        font-size: var(--nymbal-font-size-xs, 0.75rem);
        font-weight: var(--nymbal-font-weight-bold, 700);
      }
      [part~='step-active'] {
        color: var(--nymbal-color-primary, #18181b);
        font-weight: var(--nymbal-font-weight-medium, 500);
      }
      [part~='step-active']::before {
        background-color: var(--nymbal-color-primary, #18181b);
        border-color: var(--nymbal-color-primary, #18181b);
        color: var(--nymbal-color-text-inverse, #fff);
      }
      [part~='step-done']::before {
        content: '\\2713';
        background-color: var(--nymbal-color-success, #16a34a);
        border-color: var(--nymbal-color-success, #16a34a);
        color: var(--nymbal-color-text-inverse, #fff);
      }
      [part~='step-divider'] {
        width: 40px;
        height: 2px;
        flex-shrink: 0;
        margin: 0 var(--nymbal-spacing-sm, 0.5rem);
        background-color: var(--nymbal-color-border, #e4e4e7);
      }
      [part~='step-divider-done'] {
        background-color: var(--nymbal-color-success, #16a34a);
      }
      @media (max-width: 640px) {
        [part~='step'] span {
          display: none;
        }
        [part~='step-divider'] {
          width: 24px;
        }
      }
      [part~='section-title'] {
        margin: 0 0 var(--nymbal-spacing-md, 1rem);
        font-size: var(--nymbal-font-size-lg, 1.125rem);
        font-weight: var(--nymbal-font-weight-bold, 700);
        color: var(--nymbal-color-primary, #18181b);
      }
      [part~='billing-same'] {
        display: flex;
        align-items: center;
        gap: var(--nymbal-spacing-sm, 0.5rem);
        margin-bottom: var(--nymbal-spacing-md, 1rem);
        font-size: var(--nymbal-font-size-sm, 0.875rem);
        cursor: pointer;
      }
      [part~='billing-title'] {
        margin: 0 0 var(--nymbal-spacing-md, 1rem);
        font-size: var(--nymbal-font-size-base, 1rem);
        font-weight: var(--nymbal-font-weight-bold, 700);
      }
      [part~='payment'] {
        margin-top: var(--nymbal-spacing-md, 1rem);
      }
      [part~='shipping-options'] {
        display: flex;
        flex-direction: column;
        gap: var(--nymbal-spacing-sm, 0.5rem);
        margin: var(--nymbal-spacing-md, 1rem) 0 0;
        padding: 0;
        border: none;
      }
      [part~='shipping-options'] legend {
        margin-bottom: var(--nymbal-spacing-sm, 0.5rem);
        padding: 0;
        font-size: var(--nymbal-font-size-base, 1rem);
        font-weight: var(--nymbal-font-weight-bold, 700);
      }
      [part~='shipping-option'] {
        display: flex;
        align-items: center;
        gap: var(--nymbal-spacing-sm, 0.5rem);
        padding: var(--nymbal-spacing-sm, 0.5rem) var(--nymbal-spacing-md, 1rem);
        border: 1px solid var(--nymbal-color-border, #e4e4e7);
        border-radius: var(--nymbal-radius-md, 0.5rem);
        font-size: var(--nymbal-font-size-sm, 0.875rem);
        cursor: pointer;
      }
      [part~='shipping-option'] span:last-child {
        margin-left: auto;
        font-weight: var(--nymbal-font-weight-medium, 500);
      }
      [part~='actions'] {
        display: flex;
        justify-content: space-between;
        gap: var(--nymbal-spacing-sm, 0.5rem);
        margin-top: var(--nymbal-spacing-lg, 1.5rem);
      }
      [part~='submit'] {
        flex: 1;
        padding: var(--nymbal-spacing-md, 1rem);
        font-size: var(--nymbal-font-size-base, 1rem);
      }
      [part~='terms'] {
        margin: var(--nymbal-spacing-sm, 0.5rem) 0 0;
        font-size: var(--nymbal-font-size-xs, 0.75rem);
        color: var(--nymbal-color-text-muted, #71717a);
        text-align: center;
      }
      [part~='summary'] {
        position: sticky;
        top: 80px;
        padding: var(--nymbal-spacing-lg, 1.5rem);
        background-color: #fafafa;
        border: 1px solid var(--nymbal-color-border, #e4e4e7);
        border-radius: var(--nymbal-radius-lg, 0.75rem);
      }
      [part~='summary-title'] {
        margin: 0 0 var(--nymbal-spacing-md, 1rem);
        padding-bottom: var(--nymbal-spacing-md, 1rem);
        font-size: var(--nymbal-font-size-lg, 1.125rem);
        font-weight: var(--nymbal-font-weight-bold, 700);
        color: var(--nymbal-color-primary, #18181b);
        border-bottom: 1px solid var(--nymbal-color-border, #e4e4e7);
      }
      [part~='items'] {
        display: flex;
        flex-direction: column;
        gap: var(--nymbal-spacing-sm, 0.5rem);
        margin-bottom: var(--nymbal-spacing-md, 1rem);
      }
      [part~='item'] {
        display: flex;
        justify-content: space-between;
        align-items: start;
        gap: var(--nymbal-spacing-sm, 0.5rem);
        font-size: var(--nymbal-font-size-sm, 0.875rem);
      }
      [part~='item-name'] {
        flex: 1;
        min-width: 0;
      }
      [part~='item-variant'],
      [part~='item-qty'] {
        flex-shrink: 0;
        color: var(--nymbal-color-text-muted, #71717a);
      }
      [part~='item-price'] {
        flex-shrink: 0;
        font-weight: var(--nymbal-font-weight-medium, 500);
      }
      dl {
        margin: 0;
      }
      dd {
        margin: 0;
        font-weight: var(--nymbal-font-weight-medium, 500);
      }
      [part~='summary-row'] {
        display: flex;
        justify-content: space-between;
        padding: var(--nymbal-spacing-xs, 0.25rem) 0;
        font-size: var(--nymbal-font-size-sm, 0.875rem);
      }
      [part~='summary-row'] dt {
        color: var(--nymbal-color-text-muted, #71717a);
      }
      [part~='total'] {
        display: flex;
        justify-content: space-between;
        margin-top: var(--nymbal-spacing-sm, 0.5rem);
        padding-top: var(--nymbal-spacing-md, 1rem);
        font-size: var(--nymbal-font-size-lg, 1.125rem);
        font-weight: var(--nymbal-font-weight-bold, 700);
        color: var(--nymbal-color-primary, #18181b);
        border-top: 1px solid var(--nymbal-color-border, #e4e4e7);
      }
    `,
  ]

  private step: Step = 'contact'
  private error: string | null = null
  private billingSame = true
  private placing = false
  private placed = false
  /** The shipping step's quote is in flight: one per submit. */
  private quotingAddress = false
  /** The option the shopper last picked: checked while its quote is in flight, whatever an earlier answer says. */
  private picked: string | null = null
  /**
   * The cart this mount last quoted for (`cartKey`); null before this mount's shipping submit. The checkout store
   * outlives the element (a client-side router keeps the client), so a quote is shown only when this mount asked for it.
   */
  private quotedCart: string | null = null
  /** Numbers each payment-step requote, so only the latest refusal is shown. */
  private requoteTurn = 0
  /** The shopper's session ended at Place Order: no order can be placed as them from this page any more. */
  private sessionEnded = false
  /** True from a step change until the next animation frame, so a second click of a double click is ignored. */
  private stepChanging = false
  private stepTurn = 0
  private heightRelease: ReturnType<typeof setTimeout> | undefined

  declare cart: unknown
  declare signInHref: string | undefined

  private readonly codes = new DiscountCodes(this, () => this.client.cart)

  protected override stores() {
    return [this.client.cart, this.client.checkout]
  }

  protected override storeSettled(store: object): void {
    if (store !== this.client.cart) return
    this.cart = undefined
    this.cartMoved()
  }

  /** The lines, sums and codes of the cart store: a quote priced another cart no longer holds. */
  private cartKey(): string {
    const { items, subtotalMinor, currency, totals, promotions } = this.client.cart.getState()
    return JSON.stringify([
      currency,
      subtotalMinor,
      items.map((i) => [i.variantId, i.qty, i.priceMinor]),
      totals?.discountTotalMinor ?? 0,
      promotions.codes.map((c) => [c.code, c.status]),
    ])
  }

  /**
   * The cart changed after this mount quoted (a cart drawer on the page, a code in the summary): the payment step prices
   * it again, so Place Order sends a total for the cart it orders; an earlier step hides the quote until the next
   * shipping submit.
   */
  private cartMoved(): void {
    if (this.quotedCart === null || this.placing || this.placed) return
    const key = this.cartKey()
    if (key === this.quotedCart) return
    if (this.step !== 'payment' && !this.quotingAddress) {
      this.quotedCart = null
      return
    }
    this.quotedCart = key
    void this.requote(() => this.client.checkout.quote())
  }

  private shownQuote(): CheckoutQuote | null {
    return this.readsStores && this.quotedCart !== null
      ? this.client.checkout.getState().quote
      : null
  }

  override connectedCallback(): void {
    super.connectedCallback()
    this.addEventListener('nymbal:payment:status', this.onPaymentStatus)
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback()
    this.removeEventListener('nymbal:payment:status', this.onPaymentStatus)
    this.releaseMainHeight()
  }

  private readonly onPaymentStatus = (): void => this.requestUpdate()

  private paymentElement(): NymbalPaymentElement | null {
    return this.querySelector<NymbalPaymentElement>('nymbal-payment-element')
  }

  /**
   * Read at each render, so a status the child reached during its own upgrade, before this listened, still holds.
   * Without a client (a server render) there is no light DOM to read, and no order to place.
   */
  private paymentBlocked(): boolean {
    return this.readsStores && this.paymentElement()?.status === 'error'
  }

  private addressForm(prefix: 'shipping' | 'billing'): NymbalAddressForm | null {
    return this.renderRoot.querySelector<NymbalAddressForm>(
      `nymbal-address-form[id-prefix="${prefix}"]`,
    )
  }

  private go(step: Step): void {
    this.holdMainHeight()
    this.step = step
    // Place Order stays disabled after an ended session, so its reason stays too.
    this.error = this.sessionEnded ? SESSION_EXPIRED : null
    this.stepChanging = true
    const turn = ++this.stepTurn
    requestAnimationFrame(() => {
      if (turn === this.stepTurn) this.stepChanging = false
    })
    this.requestUpdate()
  }

  /**
   * Keeps the main column at least as tall as the step it replaces until a double click is over. A shorter next step
   * would shorten the page under a still cursor, and the second click would land on whatever rose there (a footer
   * link), outside this element, where neither multi-click guard sees it. Released after 600 ms, past the 500 ms an OS
   * allows between the two clicks of a double click, so the column then settles to the shown step's own height.
   */
  private holdMainHeight(): void {
    const main = this.renderRoot.querySelector<HTMLElement>("[part~='main']")
    if (main === null) return
    const height = main.offsetHeight
    if (height > (Number.parseFloat(main.style.minHeight) || 0))
      main.style.minHeight = `${height}px`
    clearTimeout(this.heightRelease)
    this.heightRelease = setTimeout(() => this.releaseMainHeight(), STEP_HEIGHT_HOLD_MS)
  }

  private releaseMainHeight(): void {
    clearTimeout(this.heightRelease)
    this.heightRelease = undefined
    const main = this.renderRoot.querySelector<HTMLElement>("[part~='main']")
    if (main !== null) main.style.minHeight = ''
  }

  private showError(message: string): void {
    this.error = message
    this.requestUpdate()
  }

  /**
   * Whether a submit of `step`'s form goes ahead. The step setters are synchronous, so by a double click's second
   * click the next step has rendered under the cursor: a submit in the frame of a step change is not the shopper's.
   */
  private accepts(event: Event, step: Step): boolean {
    event.preventDefault()
    return this.step === step && !this.stepChanging
  }

  /** The second click of a multi-click is not a decision to continue or to pay; the first one already submitted. */
  private readonly onSubmitClick = (event: MouseEvent): void => {
    if (event.detail > 1) event.preventDefault()
  }

  private readonly onContact = (event: Event): void => {
    if (!this.accepts(event, 'contact')) return
    const email =
      this.renderRoot.querySelector<HTMLInputElement>('#contact-email')?.value.trim() ?? ''
    if (email === '') return this.showError('Please enter your email address.')
    this.client.checkout.setEmail(email)
    this.go('shipping')
  }

  private readonly onShipping = (event: Event): void => {
    if (!this.accepts(event, 'shipping') || this.quotingAddress) return
    const form = this.addressForm('shipping')
    if (form === null || !form.reportValidity()) return
    this.client.checkout.setShippingAddress(form.value)
    this.quotedCart = this.cartKey()
    this.quotingAddress = true
    this.error = null
    this.requestUpdate()
    void this.quoteAddress()
  }

  /**
   * The quote for the address, then the payment step. A cart that already became an order goes on with no quote: Place
   * Order then reaches the server, whose refusal names the order. Any other refusal keeps the shopper here.
   */
  private async quoteAddress(): Promise<void> {
    const checkout = this.client.checkout
    let quote = await checkout.quote()
    // The option chosen earlier is not offered at this address; the store has let it go.
    if (
      quote === null &&
      checkout.getState().errorCode === 'checkout.shipping_option_unavailable'
    ) {
      quote = await checkout.quote()
    }
    this.quotingAddress = false
    const { errorCode } = checkout.getState()
    if (quote !== null || errorCode === 'checkout.cart_empty') return this.go('payment')
    this.refused(errorCode)
  }

  private refused(errorCode: string | null): void {
    if (errorCode !== null && SESSION_ENDED.has(errorCode)) {
      this.sessionEnded = true
      return this.showError(SESSION_EXPIRED)
    }
    this.showError(errorCode === 'checkout.no_shipping' ? NO_SHIPPING : TOTAL_UNAVAILABLE)
  }

  /**
   * Prices the payment step again. A refusal says so here; a cart that already became an order says nothing, as at the
   * shipping step: Place Order reaches the server, whose refusal names the order.
   */
  private async requote(ask: () => Promise<CheckoutQuote | null>): Promise<void> {
    const turn = ++this.requoteTurn
    if (!this.sessionEnded) this.error = null
    this.requestUpdate()
    const quote = await ask()
    if (quote !== null || turn !== this.requoteTurn) return
    const { errorCode } = this.client.checkout.getState()
    if (errorCode !== 'checkout.cart_empty') this.refused(errorCode)
  }

  private readonly onShippingOption = (event: Event): void => {
    const id = (event.target as HTMLInputElement).value
    this.picked = id
    void this.requote(() => this.client.checkout.selectShippingOption(id))
  }

  private billingAddress(): Address | null {
    if (this.billingSame) return this.client.checkout.getState().shippingAddress
    const form = this.addressForm('billing')
    if (form === null || !form.reportValidity()) return null
    return form.value
  }

  private readonly onPlace = (event: Event): void => {
    if (!this.accepts(event, 'payment')) return
    if (this.placing || this.placed || this.sessionEnded || this.paymentBlocked()) return
    const billing = this.billingAddress()
    if (billing === null) return
    this.placing = true
    this.error = null
    this.requestUpdate()
    void this.place(billing)
  }

  /** Calls the SDK before its first `await`, so the in-flight flag set by the caller covers the order request. */
  private async place(billing: Address): Promise<void> {
    const checkout = this.client.checkout
    try {
      checkout.setBillingAddress(billing)
      const result = await checkout.submitPayment()
      if (result === null) {
        // A resubmit of a cart that already became an order (Back, then Place Order) goes to that order.
        const { placedOrderNumber, placedOrderKey, error, errorCode } = checkout.getState()
        if (placedOrderNumber) return this.leaveFor(placedOrderNumber, placedOrderKey ?? undefined)
        if (errorCode !== null && SESSION_ENDED.has(errorCode)) {
          this.sessionEnded = true
          return this.stay(SESSION_EXPIRED)
        }
        if (errorCode !== null && TOTAL_MOVED.has(errorCode)) return this.stay(TOTAL_CHANGED)
        return this.stay(error ?? PAYMENT_FAILED)
      }
      if (result.payment.status === 'failed') {
        return this.stay(checkout.getState().error ?? PAYMENT_FAILED)
      }
      // Confirmed only when the driver says the payment went through; otherwise the order shows it awaiting payment.
      if (result.payment.status === 'requires_action') {
        const { email, billingAddress } = checkout.getState()
        const confirmation = await this.confirm(result.paymentIntent.clientSecret, {
          ...(email !== '' && { email }),
          ...(billingAddress !== null && { billing: billingAddress }),
        })
        if (!confirmation.ok) return this.stay(confirmation.error)
        if (confirmation.confirmed) checkout.markConfirmed()
      }
      this.leaveFor(result.orderNumber, result.orderKey)
    } catch (err) {
      this.stay(err instanceof Error && err.message !== '' ? err.message : PAYMENT_FAILED)
    }
  }

  private confirm(
    clientSecret: string,
    context: PaymentConfirmContext,
  ): Promise<PaymentConfirmation> {
    const element = this.paymentElement()
    if (typeof element?.confirm !== 'function') return Promise.resolve(NO_PAYMENT_ELEMENT)
    return element.confirm(clientSecret, context)
  }

  private stay(message: string): void {
    this.placing = false
    this.showError(message)
  }

  /**
   * Place Order stays disabled from here through the page's navigation. `orderKey`, when the answer carried one, lets
   * the order's page read it with no session.
   */
  private leaveFor(orderNumber: string, orderKey: string | undefined): void {
    this.client.checkout.reset()
    this.placing = false
    this.placed = true
    this.requestUpdate()
    this.dispatchEvent(
      new CustomEvent('nymbal:checkout:placed', {
        bubbles: true,
        composed: true,
        detail: { orderNumber, ...(orderKey !== undefined && { orderKey }) },
      }),
    )
  }

  private readonly onBillingSame = (event: Event): void => {
    this.billingSame = (event.target as HTMLInputElement).checked
    this.requestUpdate()
  }

  private back(step: Step): () => void {
    return () => {
      if (!this.placing && !this.placed) this.go(step)
    }
  }

  private renderSteps() {
    const current = STEPS.indexOf(this.step)
    return html`
      <div part="steps" data-testid="checkout-steps">
        ${STEPS.map((step, index) => {
          const state = index < current ? ' step-done' : index === current ? ' step-active' : ''
          return html`
            ${index > 0
              ? html`<div
                  part="step-divider${index <= current ? ' step-divider-done' : ''}"
                  aria-hidden="true"
                ></div>`
              : nothing}
            <div
              part="step${state}"
              data-testid="checkout-step-${step}"
              aria-current=${index === current ? 'step' : nothing}
            >
              <span>${STEP_LABELS[step]}</span>
            </div>
          `
        })}
      </div>
    `
  }

  private renderContact() {
    return html`
      <section part="section" data-testid="checkout-contact" ?hidden=${this.step !== 'contact'}>
        <form part="form" method="dialog" @submit=${this.onContact}>
          <h2 part="section-title">Contact Information</h2>
          ${renderField({
            id: 'contact-email',
            name: 'email',
            label: 'Email Address',
            type: 'email',
            autocomplete: 'email',
            required: true,
            placeholder: 'you@example.com',
          })}
          <div part="actions">
            <button
              type="submit"
              part="submit"
              class="btn btn-primary"
              data-testid="contact-continue"
              @click=${this.onSubmitClick}
            >
              <slot name="contact-continue-label">Continue to Shipping</slot>
            </button>
          </div>
        </form>
      </section>
    `
  }

  private renderShipping() {
    return html`
      <section part="section" data-testid="checkout-shipping" ?hidden=${this.step !== 'shipping'}>
        <form part="form" method="dialog" novalidate @submit=${this.onShipping}>
          <h2 part="section-title">Shipping Address</h2>
          <nymbal-address-form
            id-prefix="shipping"
            data-testid="shipping-form"
          ></nymbal-address-form>
          <div part="actions">
            <button
              type="button"
              part="back"
              class="btn btn-secondary"
              @click=${this.back('contact')}
            >
              Back
            </button>
            <button
              type="submit"
              part="submit"
              class="btn btn-primary"
              data-testid="shipping-continue"
              @click=${this.onSubmitClick}
            >
              <slot name="shipping-continue-label">Continue to Payment</slot>
            </button>
          </div>
        </form>
      </section>
    `
  }

  private renderShippingOptions(quote: CheckoutQuote | null, quoting: boolean) {
    if (quote === null) return nothing
    const checked = quoting && this.picked !== null ? this.picked : quote.shippingOptionId
    return html`
      <fieldset part="shipping-options" data-testid="checkout-shipping-options">
        <legend>Delivery</legend>
        ${quote.options.map(
          (option) => html`
            <label part="shipping-option">
              <input
                type="radio"
                name="shipping-option"
                value=${option.id}
                data-testid="checkout-shipping-option-${option.id}"
                .checked=${option.id === checked}
                ?disabled=${this.placing || this.placed}
                @change=${this.onShippingOption}
              />
              <span>${option.name}</span>
              <span>${priceOrFree(option.amountMinor, quote.currency)}</span>
            </label>
          `,
        )}
      </fieldset>
    `
  }

  private renderPayment() {
    const busy = this.placing || this.placed
    const quote = this.shownQuote()
    const quoting = this.readsStores && this.client.checkout.getState().quoting
    return html`
      <section part="section" data-testid="checkout-payment" ?hidden=${this.step !== 'payment'}>
        <form part="form" method="dialog" novalidate @submit=${this.onPlace}>
          <h2 part="section-title">Payment</h2>
          <label part="billing-same">
            <input
              type="checkbox"
              id="billing-same"
              data-testid="billing-same"
              .checked=${this.billingSame}
              @change=${this.onBillingSame}
            />
            Billing address same as shipping
          </label>
          <div part="billing" data-testid="billing-address" ?hidden=${this.billingSame}>
            <h3 part="billing-title">Billing Address</h3>
            <nymbal-address-form id-prefix="billing"></nymbal-address-form>
          </div>
          ${this.renderShippingOptions(quote, quoting)}
          <div part="payment"><slot name="payment"></slot></div>
          <div part="actions">
            <button
              type="button"
              part="back"
              class="btn btn-secondary"
              ?disabled=${busy}
              @click=${this.back('shipping')}
            >
              Back
            </button>
            <button
              type="submit"
              part="submit"
              class="btn btn-primary"
              data-testid="place-order"
              ?disabled=${busy || quoting || this.sessionEnded || this.paymentBlocked()}
              @click=${this.onSubmitClick}
            >
              ${this.placing
                ? 'Processing...'
                : html`<slot name="place-order-label">Place Order</slot>`}
            </button>
          </div>
          <p part="terms">
            <slot name="terms">By placing your order, you agree to our terms and conditions.</slot>
          </p>
        </form>
      </section>
    `
  }

  private renderLine(item: CartItem, currency: string) {
    return html`
      <div part="item">
        <span part="item-name">${item.productName}</span>
        ${item.variantName ? html`<span part="item-variant">${item.variantName}</span>` : nothing}
        <span part="item-qty">x${item.qty}</span>
        <span part="item-price">${formatPrice(item.priceMinor * item.qty, currency)}</span>
      </div>
    `
  }

  /** Before a quote: the cart's discount, when it has one, and shipping still to come. */
  private renderUnquoted(discountTotalMinor: number, currency: string) {
    return html`
      ${discountTotalMinor > 0
        ? html`<div part="summary-row">
            <dt>Discount</dt>
            <dd data-testid="checkout-summary-discount">
              −${formatPrice(discountTotalMinor, currency)}
            </dd>
          </div>`
        : nothing}
      <div part="summary-row">
        <dt>Shipping</dt>
        <dd>calculated at the next step</dd>
      </div>
    `
  }

  /** The quote's rows: discount and tax only when there are any, tax marked when the prices hold it. */
  private renderQuoted(quote: CheckoutQuote) {
    const { totals, currency } = quote
    const option = quote.options.find((o) => o.id === quote.shippingOptionId)
    return html`
      ${totals.discountTotalMinor > 0
        ? html`<div part="summary-row">
            <dt>Discount</dt>
            <dd data-testid="checkout-summary-discount">
              −${formatPrice(totals.discountTotalMinor, currency)}
            </dd>
          </div>`
        : nothing}
      <div part="summary-row">
        <dt>Shipping${option === undefined ? '' : ` (${option.name})`}</dt>
        <dd data-testid="checkout-summary-shipping">
          ${priceOrFree(totals.shippingTotalMinor, currency)}
        </dd>
      </div>
      ${totals.taxTotalMinor > 0
        ? html`<div part="summary-row">
            <dt>${totals.pricesIncludeTax ? 'Tax (included)' : 'Tax'}</dt>
            <dd data-testid="checkout-summary-tax">
              ${formatPrice(totals.taxTotalMinor, currency)}
            </dd>
          </div>`
        : nothing}
    `
  }

  private renderSummary() {
    const cart = shownCart(this, this.cart, this.readsStores ? this.client : null)
    const quote = this.shownQuote()
    const currency = quote?.currency || cart.currency || 'GBP'
    const subtotalMinor = quote?.totals.subtotalMinor ?? cart.subtotalMinor
    const totalMinor = quote?.totals.totalMinor ?? cart.totalMinor
    return html`
      <aside part="summary" data-testid="checkout-summary">
        <h2 part="summary-title"><slot name="summary-title">Order Summary</slot></h2>
        ${cart.items.length === 0
          ? nothing
          : html`<div part="items">
              ${cart.items.map((item) => this.renderLine(item, currency))}
            </div>`}
        ${this.codes.render(cart.codes, this.placing || this.placed)}
        <dl>
          <div part="summary-row subtotal">
            <dt>Subtotal</dt>
            <dd data-testid="cart-subtotal">${formatPrice(subtotalMinor, currency)}</dd>
          </div>
          ${quote === null
            ? this.renderUnquoted(cart.discountTotalMinor, currency)
            : this.renderQuoted(quote)}
        </dl>
        <div part="total">
          <span>Total</span>
          <span data-testid="checkout-summary-total">${formatPrice(totalMinor, currency)}</span>
        </div>
      </aside>
    `
  }

  protected override render() {
    return html`
      <h1 part="title"><slot name="title">Checkout</slot></h1>
      ${this.renderSteps()}
      ${this.error === null
        ? nothing
        : html`<div part="error" role="alert" data-testid="checkout-error">${this.error}</div>`}
      ${this.sessionEnded
        ? html`<a data-testid="checkout-sign-in" href=${this.signInHref || SIGN_IN_HREF}
            >Sign in</a
          >`
        : nothing}
      <div part="layout">
        <div part="main">
          ${this.renderContact()} ${this.renderShipping()} ${this.renderPayment()}
        </div>
        ${this.renderSummary()}
      </div>
    `
  }
}
