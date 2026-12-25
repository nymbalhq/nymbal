import {
  ORDER_EMAIL_HEADER,
  ORDER_KEY_HEADER,
  type AlertKind,
  type CheckoutQuote,
  type Customer,
  type CustomerAddress,
  type CustomerSession,
  type Order,
  type PublicReviewsResult,
  type ReviewResult,
  type ShopperCart,
  type ShopperOrder,
  type StoreCapabilities,
} from '@nymbalhq/types'
import type { CommerceAdapter } from './commerce-adapter.js'
import type { FetchClient } from './fetch-client.js'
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

export function createNymbalApiAdapter(fetchClient: FetchClient): CommerceAdapter {
  // One read for a signed-in owner's order and a guest's: the key and the email, when given, go in headers.
  const getOrder = (orderNumber: string, { key, email }: { key?: string; email?: string } = {}) =>
    fetchClient.request<ShopperOrder>(
      'GET',
      `/api/orders/${encodeURIComponent(orderNumber)}`,
      undefined,
      {
        headers: {
          ...(key !== undefined && { [ORDER_KEY_HEADER]: key }),
          ...(email !== undefined && { [ORDER_EMAIL_HEADER]: email }),
        },
      },
    )

  return {
    capabilities: {
      get() {
        return fetchClient.request<StoreCapabilities>('GET', '/api/capabilities')
      },
    },

    cart: {
      get() {
        return fetchClient.request<ShopperCart>('GET', '/api/cart')
      },
      addItem(variantId: string, qty: number) {
        return fetchClient.request<ShopperCart>('POST', '/api/cart/items', { variantId, qty })
      },
      removeItem(variantId: string) {
        return fetchClient.request<ShopperCart>(
          'DELETE',
          `/api/cart/items/${encodeURIComponent(variantId)}`,
        )
      },
      updateQuantity(variantId: string, qty: number) {
        return fetchClient.request<ShopperCart>(
          'PATCH',
          `/api/cart/items/${encodeURIComponent(variantId)}`,
          { qty },
        )
      },
      clear() {
        return fetchClient.request<ShopperCart>('DELETE', '/api/cart')
      },
      addCode(code: string) {
        return fetchClient.request<ShopperCart>('POST', '/api/cart/codes', { code })
      },
      removeCode(code: string) {
        return fetchClient.request<ShopperCart>(
          'DELETE',
          `/api/cart/codes/${encodeURIComponent(code)}`,
        )
      },
    },

    products: {
      getBySlug(slug: string) {
        return fetchClient.request<DenormalisedProduct>(
          'GET',
          `/api/products/${encodeURIComponent(slug)}`,
        )
      },
      list(params?: ProductListParams) {
        const search = new URLSearchParams()
        if (params?.limit !== undefined) search.set('limit', String(params.limit))
        if (params?.cursor !== undefined) search.set('cursor', params.cursor)
        if (params?.category !== undefined) search.set('category', params.category)
        if (params?.sort !== undefined) search.set('sort', params.sort)
        const qs = search.toString()
        return fetchClient.request<ProductListResult>('GET', `/api/products${qs ? `?${qs}` : ''}`)
      },
      search(query: string, params?: ProductSearchParams) {
        const search = new URLSearchParams()
        search.set('q', query)
        if (params?.limit !== undefined) search.set('limit', String(params.limit))
        if (params?.cursor !== undefined) search.set('cursor', params.cursor)
        if (params?.category !== undefined) search.set('category', params.category)
        if (params?.origin !== undefined) search.set('origin', params.origin)
        return fetchClient.request<ProductSearchResult>(
          'GET',
          `/api/products/search?${search.toString()}`,
        )
      },
    },

    checkout: {
      create(details: CheckoutDetails) {
        // Placed as the signed-in customer or refused: never re-sent as a guest after a failed refresh.
        return fetchClient.request<CheckoutResult>('POST', '/api/checkout', details, {
          keepIdentity: true,
        })
      },
      quote(details: CheckoutQuoteDetails) {
        // Priced as the signed-in customer (their exemption) or refused, as the checkout it leads to is.
        return fetchClient.request<CheckoutQuote>('POST', '/api/checkout/quote', details, {
          keepIdentity: true,
        })
      },
    },

    customers: {
      register(params: RegisterParams) {
        return fetchClient.request<AuthResult | VerificationSent>(
          'POST',
          '/api/auth/register',
          params,
        )
      },
      login(email: string, password: string) {
        return fetchClient.request<AuthResult>('POST', '/api/auth/login', { email, password })
      },
      async requestPasswordReset(email: string) {
        await fetchClient.request<{ sent: string }>('POST', '/api/auth/forgot-password', { email })
      },
      resetPassword(token: string, password: string) {
        return fetchClient.request<AuthResult>('POST', '/api/auth/reset-password', {
          token,
          password,
        })
      },
      verifyEmail(token: string) {
        return fetchClient.request<AuthResult>('POST', '/api/auth/verify-email', { token })
      },
      async resendVerification(email: string) {
        await fetchClient.request<{ sent: string }>('POST', '/api/auth/resend-verification', {
          email,
        })
      },
      changePassword(currentPassword: string, newPassword: string) {
        return fetchClient.request<AuthResult>('PATCH', '/api/customers/me/password', {
          currentPassword,
          newPassword,
        })
      },
      async logout() {
        await fetchClient.request<{ ok: boolean }>('POST', '/api/auth/logout')
      },
      async listSessions() {
        return (
          await fetchClient.request<{ sessions: CustomerSession[] }>(
            'GET',
            '/api/customers/me/sessions',
          )
        ).sessions
      },
      endSession(id: string) {
        return fetchClient.request<{ ended: true; current: boolean }>(
          'DELETE',
          `/api/customers/me/sessions/${encodeURIComponent(id)}`,
        )
      },
      async endAllSessions() {
        await fetchClient.request<{ ended: 'all' }>('DELETE', '/api/customers/me/sessions')
      },
      refresh() {
        return fetchClient.request<{ accessToken: string; expiresIn: number }>(
          'POST',
          '/api/auth/refresh',
          undefined,
          { authRefresh: true },
        )
      },
      getProfile() {
        return fetchClient.request<Customer>('GET', '/api/customers/me')
      },
      updateProfile(updates: Partial<Pick<Customer, 'firstName' | 'lastName' | 'phone'>>) {
        return fetchClient.request<Customer>('PATCH', '/api/customers/me', updates)
      },
      listAddresses() {
        return fetchClient.request<CustomerAddress[]>('GET', '/api/customers/me/addresses')
      },
      addAddress(address: NewAddress) {
        return fetchClient.request<CustomerAddress>('POST', '/api/customers/me/addresses', address)
      },
      async removeAddress(id: string) {
        await fetchClient.request<{ ok: boolean }>(
          'DELETE',
          `/api/customers/me/addresses/${encodeURIComponent(id)}`,
        )
      },
      async listOrders(params?: { cursor?: string }): Promise<OrderPage> {
        const qs =
          params?.cursor !== undefined ? `?cursor=${encodeURIComponent(params.cursor)}` : ''
        const { data, meta } = await fetchClient.requestWithMeta<Order[]>('GET', `/api/orders${qs}`)
        const nextCursor = typeof meta.nextCursor === 'string' ? meta.nextCursor : null
        return { items: data ?? [], nextCursor }
      },
      getOrder,
    },

    orders: {
      get: getOrder,
      async requestLink({ orderNumber, email }: { orderNumber: string; email: string }) {
        await fetchClient.request<{ sent: string }>('POST', '/api/orders/link', {
          orderNumber,
          email,
        })
      },
    },

    recentlyViewed: {
      async record(productId: string) {
        await fetchClient.request<void>('POST', '/api/recently-viewed', { productId })
      },
      list() {
        return fetchClient.request<{ items: DenormalisedProduct[] }>('GET', '/api/recently-viewed')
      },
    },

    reviews: {
      getForProduct(productId: string, params?: { limit?: number; cursor?: string }) {
        const search = new URLSearchParams()
        if (params?.limit !== undefined) search.set('limit', String(params.limit))
        if (params?.cursor !== undefined) search.set('cursor', params.cursor)
        const qs = search.toString()
        return fetchClient.request<PublicReviewsResult>(
          'GET',
          `/api/products/${encodeURIComponent(productId)}/reviews${qs ? `?${qs}` : ''}`,
        )
      },
      submit(review: { productId: string; rating: number; title: string; body: string }) {
        return fetchClient.request<ReviewResult>('POST', '/api/reviews', review)
      },
    },

    alerts: {
      subscribe(request: { email: string; variantId: string; kind: AlertKind }) {
        return fetchClient.request<{ status: 'pending' }>('POST', '/api/alerts/subscribe', request)
      },
    },

    newsletter: {
      subscribe(request: { email: string }) {
        return fetchClient.request<{ status: 'pending' }>(
          'POST',
          '/api/newsletter/subscribe',
          request,
        )
      },
    },
  }
}
