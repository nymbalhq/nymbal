import { cache } from 'react'
import { unstable_rethrow } from 'next/navigation'
import type {
  DenormalisedProduct,
  ProductListResult,
  ProductSearchResult,
  ReviewsListResult,
} from '@nymbalhq/sdk'
import {
  DEFAULT_PRODUCT_SORT,
  ORDER_EMAIL_HEADER,
  ORDER_KEY_HEADER,
  PRODUCT_SORT_KEYS,
  SHOPPER_ATTESTATION_HEADER,
} from '@nymbalhq/types'
import type {
  AlertKind,
  Category,
  CategorySummary,
  ProductSortKey,
  ShopperCart,
  ShopperOrder,
  StoreCapabilities,
} from '@nymbalhq/types'
import type { CartProjection } from '@nymbalhq/web-components'

const API_URL = process.env.NYMBAL_API_URL ?? 'http://localhost:3001'

/**
 * Seconds a catalog read stays in Next's data cache: each is at least the TTL of the longest route that reads it, since
 * a route's TTL is the smallest of its segment's and its fetches'. NYMBAL_CATALOG_REVALIDATE_S replaces every one.
 */
const CATALOG_REVALIDATE_S = {
  capabilities: 3600,
  categories: 21600,
  product: 300,
  products: 300,
  reviews: 60,
} as const

function revalidateOf(read: keyof typeof CATALOG_REVALIDATE_S, seconds?: number): number {
  const override = Number(process.env.NYMBAL_CATALOG_REVALIDATE_S)
  if (Number.isInteger(override) && override > 0) return override
  return seconds ?? CATALOG_REVALIDATE_S[read]
}

/**
 * A catalog read through Next's data cache. It resolves a 200 or a 404 (an answer about the data, which the caller
 * reads); a network error, a 5xx or any other refusal (a rate limit's 429) rejects, so a failed first render is an
 * error Next does not cache and a failed regeneration keeps the last good page, where an empty value would be cached
 * for every shopper. `next dev` caches no page but still keeps fetches, so there the read is fresh and a catalog edit
 * shows at once.
 */
async function catalogFetch(
  url: string,
  read: keyof typeof CATALOG_REVALIDATE_S,
  seconds?: number,
): Promise<Response> {
  const res = await fetch(
    url,
    process.env.NODE_ENV === 'development'
      ? { cache: 'no-store' }
      : { next: { revalidate: revalidateOf(read, seconds) } },
  )
  if (!res.ok && res.status !== 404) throw new Error(`[api] GET ${url} answered ${res.status}`)
  return res
}

export async function fetchProducts(params?: {
  limit?: number
  cursor?: string
  category?: string
  sort?: ProductSortKey
}): Promise<ProductListResult> {
  const url = new URL('/api/products', API_URL)
  if (params?.limit) url.searchParams.set('limit', String(params.limit))
  if (params?.cursor) url.searchParams.set('cursor', params.cursor)
  if (params?.category) url.searchParams.set('category', params.category)
  if (params?.sort) url.searchParams.set('sort', params.sort)

  const res = await catalogFetch(url.toString(), 'products')
  if (!res.ok) return { items: [], nextCursor: null }
  const envelope = (await res.json()) as { data: ProductListResult }
  return envelope.data ?? { items: [], nextCursor: null }
}

/** What the store can do, which decides what the page renders; null when the API has no capabilities to report. */
export async function fetchCapabilities(): Promise<StoreCapabilities | null> {
  const res = await catalogFetch(`${API_URL}/api/capabilities`, 'capabilities')
  if (!res.ok) return null
  const envelope = (await res.json()) as { data: StoreCapabilities }
  return envelope.data ?? null
}

/** The capabilities for a shopper's page, which renders per request: null when the read fails, a fallback never cached. */
export async function shopperCapabilities(): Promise<StoreCapabilities | null> {
  try {
    return await fetchCapabilities()
  } catch (err) {
    unstable_rethrow(err)
    console.error('[api] capabilities read failed', err)
    return null
  }
}

/** The sort a listing URL asks for, among the store's keys; a missing or unknown `?sort=` is the store's default. */
export function sortFromSearchParams(
  params: { sort?: string | string[] },
  catalog?: StoreCapabilities['catalog'],
): ProductSortKey {
  const sort = Array.isArray(params.sort) ? params.sort[0] : params.sort
  const keys = catalog?.sortKeys ?? PRODUCT_SORT_KEYS
  return keys.find((key) => key === sort) ?? catalog?.defaultSort ?? DEFAULT_PRODUCT_SORT
}

/**
 * The product, or null when the API has none by that slug (a 404, the only answer that is null). `revalidateS` is the
 * caller's route TTL when it is shorter than the default: callers share one data-cache entry, and Next judges its
 * staleness by each caller's own seconds, so the PDP's 60 s regeneration reads stock no older than 60 s.
 */
export async function fetchProduct(
  slug: string,
  revalidateS?: number,
): Promise<DenormalisedProduct | null> {
  const url = `${API_URL}/api/products/${encodeURIComponent(slug)}`
  const res = await catalogFetch(url, 'product', revalidateS)
  if (res.status === 404) return null
  const envelope = (await res.json()) as { data: DenormalisedProduct }
  return envelope.data ?? null
}

/** The store's categories as the API lists them; never a list of its own, which a cached page would then show. */
export async function fetchCategories(): Promise<CategorySummary[]> {
  const url = `${API_URL}/api/categories`
  const res = await catalogFetch(url, 'categories')
  if (!res.ok) throw new Error(`[api] GET ${url} answered ${res.status}`)
  const envelope = (await res.json()) as { data: CategorySummary[] }
  return envelope.data
}

/** A category with its SEO fields and buying guide, or null when the API has none by that slug (a 404). */
export async function fetchCategory(slug: string): Promise<Category | null> {
  const url = `${API_URL}/api/categories/${encodeURIComponent(slug)}`
  const res = await catalogFetch(url, 'categories')
  if (res.status === 404) return null
  const envelope = (await res.json()) as { data?: Category | null }
  if (!envelope.data) throw new Error(`[api] GET ${url} answered no data`)
  return envelope.data
}

/**
 * The order its key opens, `key` being the confirmation URL's `?key=`. `'expired'` when the API says the key has
 * expired, so the page can ask for the order's email. Null on any other 404, which the API answers alike for an
 * unknown number and an order read without its key; rejects when the API fails, so the order page's failed read is a
 * 500 and never a not-found page for an order the shopper has. The key goes in a header, never in the API's URL.
 */
export async function loadOrder(
  orderNumber: string,
  key?: string,
): Promise<ShopperOrder | 'expired' | null> {
  const url = `${API_URL}/api/orders/${encodeURIComponent(orderNumber)}`
  const res = await fetch(url, {
    cache: 'no-store',
    headers: key ? { [ORDER_KEY_HEADER]: key } : {},
  })
  if (res.status === 404) {
    const refusal = (await res.json().catch(() => null)) as { error?: { code?: string } } | null
    return refusal?.error?.code === 'orders.key_expired' ? 'expired' : null
  }
  if (!res.ok) throw new Error(`[api] GET ${url} answered ${res.status}`)
  const envelope = (await res.json()) as { data?: ShopperOrder | null }
  if (!envelope.data) throw new Error(`[api] GET ${url} answered no data`)
  return envelope.data
}

// The two calls below serve the order page's forms only when its script did not run. From this server they count
// against the shopper's address only when they echo the attestation the API sent with the page (`shopperHeaders`).

/** The page request's `x-nymbal-shopper`, set by the API that forwarded it; `{}` when no API forwarded it. */
export function shopperHeaders(headers: Headers): Record<string, string> {
  const value = headers.get(SHOPPER_ATTESTATION_HEADER)
  return value === null ? {} : { [SHOPPER_ATTESTATION_HEADER]: value }
}

/**
 * The order its expired key opens beside the order's email; `'not-found'` when the email does not open it (the API's
 * unknown-number 404), `'limited'` on the API's 429; rejects on any other failure. The email goes in a header.
 */
export async function openExpiredOrder(
  orderNumber: string,
  key: string,
  email: string,
  forwarded: Record<string, string> = {},
): Promise<ShopperOrder | 'not-found' | 'limited'> {
  const url = `${API_URL}/api/orders/${encodeURIComponent(orderNumber)}`
  const res = await fetch(url, {
    cache: 'no-store',
    headers: { ...forwarded, [ORDER_KEY_HEADER]: key, [ORDER_EMAIL_HEADER]: email },
  })
  if (res.status === 404) return 'not-found'
  if (res.status === 429) return 'limited'
  if (!res.ok) throw new Error(`[api] GET ${url} answered ${res.status}`)
  const envelope = (await res.json()) as { data?: ShopperOrder | null }
  if (!envelope.data) throw new Error(`[api] GET ${url} answered no data`)
  return envelope.data
}

const CSRF_COOKIE = 'nymbal.csrf'
const CSRF_HEADER = 'x-csrf-token'

/**
 * Asks the API to mail the order's link to the order's email; `'sent'` whatever matched (the API answers alike),
 * `'limited'` on its 429; rejects on any other failure. The route is CSRF-checked, so the token `GET /api/csrf` gives
 * goes back as both its cookie and its header.
 */
export async function requestOrderLink(
  orderNumber: string,
  email: string,
  forwarded: Record<string, string> = {},
): Promise<'sent' | 'limited'> {
  const issued = await fetch(`${API_URL}/api/csrf`, { cache: 'no-store', headers: forwarded })
  if (!issued.ok) throw new Error(`[api] GET /api/csrf answered ${issued.status}`)
  const { token } = ((await issued.json()) as { data: { token: string } }).data
  const res = await fetch(`${API_URL}/api/orders/link`, {
    method: 'POST',
    headers: {
      ...forwarded,
      'content-type': 'application/json',
      accept: 'application/json',
      cookie: `${CSRF_COOKIE}=${token}`,
      [CSRF_HEADER]: token,
    },
    body: JSON.stringify({ orderNumber, email }),
    cache: 'no-store',
  })
  if (res.status === 202) return 'sent'
  if (res.status === 429) return 'limited'
  throw new Error(`[api] POST /api/orders/link answered ${res.status}`)
}

export async function fetchReviews(productId: string): Promise<ReviewsListResult> {
  const res = await catalogFetch(
    `${API_URL}/api/products/${encodeURIComponent(productId)}/reviews`,
    'reviews',
  )
  if (!res.ok) return { items: [], nextCursor: null }
  const envelope = (await res.json()) as { data: ReviewsListResult }
  return envelope.data ?? { items: [], nextCursor: null }
}

export type { CartProjection }

const CART_COOKIE = 'nymbal.cart'
const NO_LINES = { items: [], subtotalMinor: 0, currency: '', itemCount: 0 }
const NO_CODES = { discountTotalMinor: 0, totalMinor: 0, codes: [] }

/** The `nymbal.cart` value in a request's Cookie header, or null. */
function cartToken(cookie: string | null): string | null {
  for (const pair of (cookie ?? '').split(';')) {
    const [name, ...value] = pair.trim().split('=')
    if (name === CART_COOKIE && value.length > 0) return value.join('=')
  }
  return null
}

/**
 * The shopper's cart, read with the request's `nymbal.cart` cookie, as the projection the elements take; once per
 * request, however many server components ask. Null without the cookie: `GET /api/cart` with none would make a cart
 * the page could not keep, so the element renders its shell and the browser fills it. The cookie reaches this server
 * when the store and the API share a host or a proxy.
 */
export const fetchCart = cache(async (cookie: string | null): Promise<CartProjection | null> => {
  const token = cartToken(cookie)
  if (token === null) return null
  try {
    const res = await fetch(`${API_URL}/api/cart`, {
      cache: 'no-store',
      headers: { Cookie: `${CART_COOKIE}=${token}` },
    })
    if (!res.ok) return null
    const cart = ((await res.json()) as { data: ShopperCart }).data
    return {
      items: cart.items,
      subtotalMinor: cart.subtotalMinor,
      currency: cart.currency,
      itemCount: cart.items.reduce((n, item) => n + item.qty, 0),
      discountTotalMinor: cart.totals.discountTotalMinor,
      totalMinor: cart.totals.totalMinor,
      codes: cart.promotions.codes,
    }
  } catch (err) {
    unstable_rethrow(err)
    console.error('[api] fetchCart failed', err)
    return null
  }
})

/** Whether a request's Cookie header carries the shopper's `nymbal.cart` cookie. */
export function hasCartCookie(cookie: string | null): boolean {
  return cartToken(cookie) !== null
}

/**
 * The cart the cart page renders from: the empty cart without a `nymbal.cart` cookie, since the cart lives behind it,
 * else `fetchCart`'s answer, where null (a failed read) is an unknown cart and never shown as empty.
 */
export async function cartPageCart(cookie: string | null): Promise<CartProjection | null> {
  if (!hasCartCookie(cookie)) return { ...NO_LINES, ...NO_CODES }
  return fetchCart(cookie)
}

/** The search the search page shows for `q` (and its category), as the search store would hold it. */
export async function fetchSearch(
  q: string,
  category: string | null,
): Promise<ProductSearchResult | null> {
  const url = new URL('/api/products/search', API_URL)
  url.searchParams.set('q', q)
  if (category) url.searchParams.set('category', category)
  try {
    const res = await fetch(url.toString(), { cache: 'no-store' })
    if (!res.ok) return null
    return ((await res.json()) as { data: ProductSearchResult }).data ?? null
  } catch (err) {
    unstable_rethrow(err)
    console.error('[api] fetchSearch failed', err)
    return null
  }
}

/** An alert or newsletter link's token posted to the API from this server; null when the API refuses the link (404, or 400). */
async function postAlertToken<T>(
  path: string,
  token: string,
  forwarded: Record<string, string>,
): Promise<T | null> {
  const res = await fetch(`${API_URL}${path}`, {
    method: 'POST',
    headers: { ...forwarded, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ token }),
    cache: 'no-store',
  })
  if (res.status === 404 || res.status === 400) return null
  if (!res.ok) throw new Error(`[api] POST ${path} answered ${res.status}`)
  return ((await res.json()) as { data: T }).data
}

export interface AlertConfirmation {
  kind: AlertKind
  product: { name: string; slug: string }
}

/** Confirms the alert a confirmation email's link names; null when the link is not valid; rejects when the API fails. */
export function confirmAlert(
  token: string,
  forwarded: Record<string, string> = {},
): Promise<AlertConfirmation | null> {
  return postAlertToken<AlertConfirmation>('/api/alerts/confirm', token, forwarded)
}

/** Stops the alert an email's unsubscribe link names; false when the link is not valid; rejects when the API fails. */
export async function unsubscribeAlert(
  token: string,
  forwarded: Record<string, string> = {},
): Promise<boolean> {
  return (
    (await postAlertToken<{ status: 'unsubscribed' }>(
      '/api/alerts/unsubscribe',
      token,
      forwarded,
    )) !== null
  )
}

/** Presses a newsletter mail's confirm or unsubscribe link: false when the link is not valid; rejects when the API fails. */
export async function pressNewsletterLink(
  link: 'confirm' | 'unsubscribe',
  token: string,
  forwarded: Record<string, string> = {},
): Promise<boolean> {
  return (await postAlertToken(`/api/newsletter/${link}`, token, forwarded)) !== null
}
