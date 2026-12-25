import { isIP } from 'node:net'
import type { WooCommerceCredentials } from '../types.js'
import type { DimensionUnit, WeightUnit } from './mappers/units.js'
import { displayUrl } from './media.js'

export class WooCommerceApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message)
    this.name = 'WooCommerceApiError'
  }
}

export interface WcPage<T> {
  items: T[]
  total: number
  totalPages: number
}

export interface WcProduct {
  id: number
  name: string
  slug: string
  type: 'simple' | 'variable' | 'grouped' | 'external'
  status: string
  description: string
  short_description: string
  sku: string
  /** The price charged now: the sale price while a sale is live, else the regular price. */
  price: string
  regular_price: string
  sale_price: string
  on_sale: boolean
  date_on_sale_from: string | null
  date_on_sale_to: string | null
  manage_stock: boolean
  stock_quantity: number | null
  stock_status: string
  backorders: string
  low_stock_amount: number | null
  tags: Array<{ id: number; name: string; slug: string }>
  tax_status: string
  tax_class: string
  shipping_class: string
  grouped_products: number[]
  external_url: string
  categories: Array<{ id: number; name: string; slug: string }>
  images: Array<{ id: number; src: string; name: string; alt: string }>
  attributes: Array<{
    id: number
    name: string
    options: string[]
    visible: boolean
    variation: boolean
  }>
  variations: number[]
  meta_data: Array<{ key: string; value: unknown }>
  downloadable: boolean
  virtual: boolean
  weight: string
  dimensions: { length: string; width: string; height: string }
  yoast_head_json?: { title?: string; description?: string }
  /** Where WooCommerce serves the product: `/product/<slug>/` under pretty permalinks, `?p=<id>` under plain ones. */
  permalink?: string
}

export interface WcVariation {
  id: number
  sku: string
  price: string
  regular_price: string
  sale_price: string
  on_sale: boolean
  date_on_sale_from: string | null
  date_on_sale_to: string | null
  /** 'parent' when the variation sells from its parent's stock; it then reports the parent's quantity. */
  manage_stock: boolean | 'parent'
  stock_quantity: number | null
  stock_status: string
  backorders: string
  low_stock_amount: number | null
  tax_status: string
  tax_class: string
  shipping_class: string
  status: string
  attributes: Array<{ id: number; name: string; option: string }>
  weight: string
  dimensions: { length: string; width: string; height: string }
}

/** The WooCommerce store's own settings the catalogue is read in. */
export interface WcStoreSettings {
  currency: string
  weightUnit: WeightUnit
  dimensionUnit: DimensionUnit
  lowStockAmount: number
  /** Whether WooCommerce's prices include tax (`/settings/tax`); absent when that group cannot be read. */
  pricesIncludeTax?: boolean
}

const WEIGHT_UNITS: readonly string[] = ['kg', 'g', 'lbs', 'oz'] satisfies WeightUnit[]
const DIMENSION_UNITS: readonly string[] = ['m', 'cm', 'mm', 'in', 'yd'] satisfies DimensionUnit[]

export interface WcCategory {
  id: number
  name: string
  slug: string
  parent: number
  description: string
  count: number
}

export interface WcCustomer {
  id: number
  email: string
  first_name: string
  last_name: string
  username: string
  billing: WcAddress
  shipping: WcAddress
  meta_data: Array<{ key: string; value: unknown }>
  date_created: string
}

export interface WcAddress {
  first_name: string
  last_name: string
  company: string
  address_1: string
  address_2: string
  city: string
  state: string
  postcode: string
  country: string
  phone: string
  email?: string
}

export interface WcOrder {
  id: number
  number: string
  status: string
  currency: string
  date_created: string
  customer_id: number
  billing: WcAddress
  shipping: WcAddress
  line_items: Array<{
    id: number
    product_id: number
    variation_id: number
    name: string
    quantity: number
    price: number
    subtotal: string
    subtotal_tax?: string
    total: string
    total_tax?: string
    sku: string
  }>
  shipping_lines: Array<{ method_title: string; total: string; total_tax?: string }>
  fee_lines?: Array<{ id: number; name: string; total: string; total_tax: string }>
  tax_lines: Array<{ label: string; tax_total: string }>
  /** Each refund's `total` is negative: `"-9.00"`. */
  refunds?: Array<{ id: number; reason?: string; total: string }>
  discount_total: string
  /** The tax the discount took off, beside `discount_total`, which is net of it. */
  discount_tax?: string
  shipping_total: string
  total_tax: string
  total: string
  customer_note: string
  /** Typed so that nothing maps them: they are personal. */
  customer_ip_address?: string
  customer_user_agent?: string
  meta_data: Array<{ key: string; value: unknown }>
  payment_method: string
  /** Whether the shopper saw prices that included tax; the line, shipping and fee amounts are net either way. */
  prices_include_tax?: boolean
}

export interface WcReview {
  id: number
  product_id: number
  reviewer: string
  reviewer_email: string
  review: string
  rating: number
  verified: boolean
  date_created: string
}

export interface WooCommerceClientOptions {
  /** The clock each request is timed on (`requestStats`). */
  now?: () => number
}

const API_PATH = '/wp-json/wc/v3'

/** The redirects one request follows within the store's own address (scheme, host and port). */
const MAX_REDIRECTS = 3

/**
 * The store address a redirect to `to` suggests as `--url`, or null. Only an http(s) address on a host name of
 * ordinary characters, with a path of ordinary characters before the API, is suggested: the message is a command a
 * merchant may paste into a shell.
 */
function suggestedStore(to: URL): string | null {
  const at = to.pathname.indexOf(API_PATH)
  const path = to.pathname.slice(0, at)
  const ordinary =
    at >= 0 &&
    (to.protocol === 'http:' || to.protocol === 'https:') &&
    /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/.test(to.hostname) &&
    isIP(to.hostname) === 0 &&
    /^[\w.~%/-]*$/.test(path)
  return ordinary ? `${to.origin}${path}` : null
}

/** Records per page of every list the import reads. */
export const PAGE_SIZE = 100

export class WooCommerceClient {
  private readonly store: string
  private readonly base: string
  private readonly auth: string
  private readonly now: () => number
  /** Every request sent so far, retries included, and their summed wall time. */
  readonly requestStats = { count: 0, ms: 0 }

  constructor(creds: WooCommerceCredentials, opts: WooCommerceClientOptions = {}) {
    this.store = creds.url.replace(/\/$/, '')
    this.base = this.store + API_PATH
    this.auth = `Basic ${Buffer.from(`${creds.consumerKey}:${creds.consumerSecret}`).toString('base64')}`
    this.now = opts.now ?? (() => performance.now())
  }

  async healthCheck(): Promise<void> {
    const res = await this.fetchWithRetry(this.base + '/system_status')
    if (!res.ok) {
      throw new WooCommerceApiError(res.status, `Connection failed: ${res.status} ${res.statusText}`)
    }
  }

  /** A list's total from a one-item page; null when the endpoint refuses, fails, or answers with no list; a redirect throws. */
  async getTotal(resource: string, params: Record<string, string> = {}): Promise<number | null> {
    const url = this.buildUrl(resource, { ...params, per_page: '1', page: '1' })
    const answer = await this.getList(url)
    if (answer === null) return null
    const total = parseInt(answer.res.headers.get('X-WP-Total') ?? '', 10)
    return Number.isNaN(total) ? answer.items.length : total
  }

  /** The length of an unpaginated list; null when the endpoint refuses, fails, or answers with no list. */
  async getListLength(resource: string): Promise<number | null> {
    const answer = await this.getList(this.base + resource)
    return answer === null ? null : answer.items.length
  }

  private async getList(url: string): Promise<{ res: Response; items: unknown[] } | null> {
    try {
      const res = await this.fetchWithRetry(url)
      if (!res.ok) return null
      const items: unknown = await res.json()
      return Array.isArray(items) ? { res, items } : null
    } catch (error) {
      if (error instanceof WooCommerceApiError) throw error
      return null
    }
  }

  async *paginate<T>(
    resource: string,
    params: Record<string, string> = {},
    startPage = 1,
  ): AsyncGenerator<WcPage<T>> {
    let page = startPage
    while (true) {
      const url = this.buildUrl(resource, {
        ...params,
        per_page: String(PAGE_SIZE),
        page: String(page),
        orderby: 'id',
        order: 'asc',
      })
      const res = await this.fetchWithRetry(url)
      if (!res.ok) {
        throw new WooCommerceApiError(res.status, `${resource} page ${page}: ${res.statusText}`)
      }
      const items = (await res.json()) as T[]
      const total = parseInt(res.headers.get('X-WP-Total') ?? '0', 10)
      const totalPages = parseInt(res.headers.get('X-WP-TotalPages') ?? '1', 10)
      yield { items, total, totalPages }
      if (page >= totalPages) break
      page++
    }
  }

  /**
   * The currency (`/settings/general`), units and low-stock amount (`/settings/products`); null when either answer is
   * not a 2xx list of settings carrying them. A key without settings access gets a 401 or 403 here. Whether prices
   * include tax (`/settings/tax`) is read when that group answers `yes` or `no`, and left out otherwise.
   */
  async getStoreSettings(): Promise<WcStoreSettings | null> {
    const general = await this.getSettingsGroup('general')
    if (general === null) return null
    const products = await this.getSettingsGroup('products')
    if (products === null) return null
    const currency = general.get('woocommerce_currency')
    const weightUnit = products.get('woocommerce_weight_unit')
    const dimensionUnit = products.get('woocommerce_dimension_unit')
    const lowStockAmount = Number(products.get('woocommerce_notify_low_stock_amount'))
    if (
      typeof currency !== 'string' ||
      currency === '' ||
      typeof weightUnit !== 'string' ||
      !WEIGHT_UNITS.includes(weightUnit) ||
      typeof dimensionUnit !== 'string' ||
      !DIMENSION_UNITS.includes(dimensionUnit) ||
      !Number.isInteger(lowStockAmount) ||
      lowStockAmount < 0
    ) {
      return null
    }
    const pricesIncludeTax = (await this.getSettingsGroup('tax'))?.get(
      'woocommerce_prices_include_tax',
    )
    return {
      currency,
      weightUnit: weightUnit as WeightUnit,
      dimensionUnit: dimensionUnit as DimensionUnit,
      lowStockAmount,
      ...((pricesIncludeTax === 'yes' || pricesIncludeTax === 'no') && {
        pricesIncludeTax: pricesIncludeTax === 'yes',
      }),
    }
  }

  /** A settings group as id → value; null when the answer is not a 2xx list. */
  private async getSettingsGroup(group: string): Promise<Map<string, unknown> | null> {
    const answer = await this.getList(`${this.base}/settings/${group}`)
    if (answer === null) return null
    const values = new Map<string, unknown>()
    for (const item of answer.items) {
      if (typeof item === 'object' && item !== null && 'id' in item && 'value' in item) {
        values.set(String(item.id), item.value)
      }
    }
    return values
  }

  async getProductVariations(productId: number): Promise<WcVariation[]> {
    const results: WcVariation[] = []
    for await (const page of this.paginate<WcVariation>(`/products/${productId}/variations`)) {
      results.push(...page.items)
    }
    return results
  }

  private buildUrl(path: string, params: Record<string, string>): string {
    const url = new URL(this.base + path)
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v)
    return url.toString()
  }

  /**
   * The refusal of a redirect to another address, which could be any address this machine can reach. It names the
   * address and, when that is the same API elsewhere (http to https, www to the bare domain), the `--url` that reaches it.
   */
  private redirected(to: URL | null): string {
    const store = to === null ? null : suggestedStore(to)
    return (
      `${displayUrl(this.store).replace(/\/$/, '')} redirects to ${to === null ? 'an address that cannot be read' : displayUrl(to.href)}, and the import does not follow redirects. ` +
      (store !== null && store !== this.store
        ? `Run it again with the store's final address: --url ${store}`
        : "Set --url to the store's final address, the one a browser ends on, and check that nothing on the store redirects /wp-json/")
    )
  }

  private async fetchWithRetry(url: string, attempt = 0, redirects = 0): Promise<Response> {
    const started = this.now()
    let res: Response
    try {
      res = await fetch(url, { headers: { Authorization: this.auth }, redirect: 'manual' })
    } finally {
      this.requestStats.count++
      this.requestStats.ms += this.now() - started
    }
    const location = res.headers.get('location')
    if (res.status >= 300 && res.status < 400 && location !== null) {
      const next = URL.canParse(location, url) ? new URL(location, url) : null
      if (next === null || next.origin === 'null' || next.origin !== new URL(url).origin) {
        throw new WooCommerceApiError(res.status, this.redirected(next))
      }
      if (redirects >= MAX_REDIRECTS) {
        throw new WooCommerceApiError(
          res.status,
          `${displayUrl(this.store).replace(/\/$/, '')} redirects more than ${MAX_REDIRECTS} times within itself, last to ${displayUrl(next.href)}. ` +
            "Set --url to the store's final address, the one a browser ends on, and check that nothing on the store redirects /wp-json/",
        )
      }
      return this.fetchWithRetry(next.href, attempt, redirects + 1)
    }
    if (res.status === 429 && attempt < 3) {
      const retryAfter = parseInt(res.headers.get('Retry-After') ?? '5', 10)
      await sleep(retryAfter * 1000)
      return this.fetchWithRetry(url, attempt + 1, redirects)
    }
    if (res.status >= 500 && attempt < 2) {
      await sleep(1000 * (attempt + 1))
      return this.fetchWithRetry(url, attempt + 1, redirects)
    }
    return res
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}
