import type {
  AlertKind,
  CheckoutQuote,
  Customer,
  CustomerAddress,
  CustomerSession,
  PublicReviewsResult,
  ReviewResult,
  ShopperCart,
  ShopperOrder,
  StoreCapabilities,
} from '@nymbalhq/types'
import type {
  DenormalisedProduct,
  ProductListParams,
  ProductListResult,
  ProductSearchParams,
  ProductSearchResult,
  CheckoutDetails,
  CheckoutQuoteDetails,
  CheckoutResult,
  RegisterParams,
  AuthResult,
  VerificationSent,
  NewAddress,
  OrderPage,
} from '../types.js'

export interface CommerceAdapter {
  /** What the store can do (GET /api/capabilities); an adapter without it cannot tell the storefront. */
  capabilities?: {
    get(): Promise<StoreCapabilities>
  }
  /**
   * A guest's orders, read with the order's key; an expired key opens the order beside the order's email. An adapter
   * without it cannot open a guest's order.
   */
  orders?: {
    get(orderNumber: string, options?: { key?: string; email?: string }): Promise<ShopperOrder>
    /** Asks the store to email the order's link to the order's own email; it answers the same whatever matched. */
    requestLink(request: { orderNumber: string; email: string }): Promise<void>
  }
  /** The shopper's recently viewed products; an adapter without it shows none. */
  recentlyViewed?: {
    record(productId: string): Promise<void>
    list(): Promise<{ items: DenormalisedProduct[] }>
  }
  cart: {
    get(): Promise<ShopperCart>
    addItem(variantId: string, qty: number): Promise<ShopperCart>
    removeItem(variantId: string): Promise<ShopperCart>
    updateQuantity(variantId: string, qty: number): Promise<ShopperCart>
    clear(): Promise<ShopperCart>
    addCode(code: string): Promise<ShopperCart>
    removeCode(code: string): Promise<ShopperCart>
  }
  products: {
    getBySlug(slug: string): Promise<DenormalisedProduct>
    list(params?: ProductListParams): Promise<ProductListResult>
    search(query: string, params?: ProductSearchParams): Promise<ProductSearchResult>
  }
  checkout: {
    create(details: CheckoutDetails): Promise<CheckoutResult>
    /** The checkout priced for an address and a delivery option, before anything is placed. */
    quote(details: CheckoutQuoteDetails): Promise<CheckoutQuote>
  }
  customers: {
    /** Signs the customer in, or, on a store that confirms addresses, mails a link and signs nobody in. */
    register(params: RegisterParams): Promise<AuthResult | VerificationSent>
    login(email: string, password: string): Promise<AuthResult>
    /** Asks the store to mail a reset link; it answers alike whether or not the address has an account. */
    requestPasswordReset(email: string): Promise<void>
    /** Sets a password with a reset link's token, and signs the customer in. */
    resetPassword(token: string, password: string): Promise<AuthResult>
    /** Confirms the address with a mailed link's token, and signs the customer in. */
    verifyEmail(token: string): Promise<AuthResult>
    /** Asks the store to mail the confirmation link again; it answers alike whatever the address. */
    resendVerification(email: string): Promise<void>
    /** Sets a new password given the current one; every other session ends and this one is renewed. */
    changePassword(currentPassword: string, newPassword: string): Promise<AuthResult>
    logout(): Promise<void>
    /** The devices the customer is signed in on, most recently active first. */
    listSessions(): Promise<CustomerSession[]>
    /** Signs one device out; `current` says it was this one, whose cookies the answer cleared. */
    endSession(id: string): Promise<{ ended: true; current: boolean }>
    /** Signs every device out, this one included. */
    endAllSessions(): Promise<void>
    refresh(): Promise<{ accessToken: string; expiresIn: number }>
    getProfile(): Promise<Customer>
    updateProfile(
      updates: Partial<Pick<Customer, 'firstName' | 'lastName' | 'phone'>>,
    ): Promise<Customer>
    listAddresses(): Promise<CustomerAddress[]>
    addAddress(address: NewAddress): Promise<CustomerAddress>
    removeAddress(id: string): Promise<void>
    listOrders(params?: { cursor?: string }): Promise<OrderPage>
    /** `key` is the order's key from its checkout, for a reader with no session. */
    getOrder(orderNumber: string, options?: { key?: string }): Promise<ShopperOrder>
  }
  reviews: {
    getForProduct(
      productId: string,
      params?: { limit?: number; cursor?: string },
    ): Promise<PublicReviewsResult>
    submit(review: {
      productId: string
      rating: number
      title: string
      body: string
    }): Promise<ReviewResult>
  }
  alerts: {
    /**
     * Asks to be emailed when a variant is back; the store mails a confirmation first. The answer is `pending` whether
     * or not the address has an account or an alert already.
     */
    subscribe(request: {
      email: string
      variantId: string
      kind: AlertKind
    }): Promise<{ status: 'pending' }>
  }
  newsletter: {
    /**
     * Asks to join the store's newsletter list; the store mails a confirmation first. The answer is `pending` whether or
     * not the address is on the list already.
     */
    subscribe(request: { email: string }): Promise<{ status: 'pending' }>
  }
}
