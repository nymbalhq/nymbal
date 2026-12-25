import { z, type ZodTypeAny } from 'zod'
import { ASSISTANT_MASK_FIELDS } from '@nymbalhq/config'
import { CUSTOMERS_PAGE, CUSTOMERS_PAGE_MAX } from './admin-customers.js'
import { SEARCH_LIMIT } from './admin-search.js'
import { ADMIN_EMAIL } from '../services/auth-service.js'
import {
  CART_LINE_MAX_QTY,
  isCountryCode,
  isGtin,
  ORDER_STATUS_TRANSITIONS,
  PRODUCT_SORT_KEYS,
  US_STATES,
  type OrderStatus,
} from '@nymbalhq/types'

/**
 * The input of one route: what `registerAllRoutes` parses before the handler runs, and what a tool definition is
 * generated from. Unknown keys are stripped, so a handler sees only what is declared here.
 */
export interface RouteSchema {
  /** Unique, dotted: `cart.addItem`. */
  name: string
  description: string
  params?: ZodTypeAny
  query?: ZodTypeAny
  body?: ZodTypeAny
  /**
   * Every route but a GET says what its audit entry names it: the command it runs when it changes the store's records,
   * or null when it changes none an audit covers (a cart, a session, a ticket).
   */
  command?: string | null
  /**
   * The command calls a provider over the network (a payment, a notification), so a keyed one does not run inside the
   * key's transaction: the service commits its own steps around the provider call, so what it holds is committed
   * before the call.
   */
  provider?: true
  /**
   * Kept from agents: the route mints or clears credentials, streams, takes provider-signed bytes, serves files,
   * records a browser's views or spends the store's AI key.
   */
  tool?: false
  /**
   * The cookies a route reads its caller's state from, as the tool arguments that carry it instead: argument name to
   * cookie name. An agent holds no cookie jar, so the cart travels as a `cart` handle.
   */
  handles?: Record<string, string>
  /**
   * The customer fields a route's answer can carry. The assistant sends a tool's result to the AI provider as it is, so
   * `agents.assistant.customerData: false` leaves every marked route off the assistant, and the docs list them.
   */
  personal?: readonly PersonalField[]
  /**
   * The command removes, hides for good or reverses a record (a delete, an archive, a cancellation, a refund): the
   * admin's assistant runs at most MAX_DESTRUCTIVE_PER_TURN of them in one turn.
   */
  destructive?: true
  /** Kept from one agent surface while the others keep the tool: `assistant: false` is not offered to Ask. */
  agents?: { assistant?: false }
  /**
   * The admin's assistant sends each of the answer's `items` to the model as this record's summary
   * (`assistant/summary.ts`); every other reader gets the items whole.
   */
  summary?: 'order' | 'product'
  /** The answer names orders or customers the admin's assistant shows a card of, read by the admin from the store. */
  record?: 'order' | 'customer'
}

/** A customer field a route's answer can carry. */
export type PersonalField = 'email' | 'phone' | 'address'

const ALL_PERSONAL = ['email', 'phone', 'address'] as const

const id = z.string().min(1)
const cartHandle = { cart: 'nymbal.cart' }

/** Taken unchecked beyond its shape: the route answers a promotion it cannot accept with `promotion.invalid`, naming the rule. */
const promotionFields = {
  percentBps: z.unknown().optional(),
  amountOffMinor: z.unknown().optional(),
  currency: z.unknown().optional(),
  minimumSubtotalMinor: z.unknown().optional(),
  expiresAt: z.unknown().optional(),
  usageCap: z.unknown().optional(),
  active: z.unknown().optional(),
}
const promotionCreateBody = z.object({
  code: z.string(),
  kind: z.string(),
  ...promotionFields,
})
const promotionPatchBody = z.object({
  code: z.string().optional(),
  kind: z.string().optional(),
  ...promotionFields,
})
const categoryFields = {
  name: z.string().trim().min(1).max(120),
  description: z.string().max(2000).optional(),
  // Each limit names its field: the admin shows an issue's message without its path.
  seoTitle: z.string().trim().max(300, 'SEO title: at most 300 characters').optional(),
  seoDescription: z.string().trim().max(300, 'SEO description: at most 300 characters').optional(),
  guide: z.string().trim().max(5000, 'Buying guide: at most 5000 characters').optional(),
  parentId: z.string().min(1).nullable().optional(),
  position: z.number().int().min(0).optional(),
}
/** A slug the storefront's URLs can carry; the service refuses only an empty or taken one, as the importer's fit. */
const categoryCreateBody = z.object({
  slug: z
    .string()
    .max(80)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  ...categoryFields,
})
/** Strict, so a slug sent to be changed is refused rather than dropped: slugs do not change. */
const categoryPatchBody = z
  .object({ ...categoryFields, name: categoryFields.name.optional() })
  .strict()
/** A query value as the HTTP layer hands it over: repeated keys arrive as an array. */
const queryValue = z.union([z.string(), z.array(z.string())]).optional()
/** A list's paging, described for a tool: its default and maximum page size. */
function pagingOf(size: number, max: number) {
  return {
    limit: queryValue.describe(`How many to answer: ${size} by default, at most ${max}.`),
    offset: queryValue.describe('How many to skip, to page through the list (0 by default).'),
  }
}
const orderStatus = z.enum(Object.keys(ORDER_STATUS_TRANSITIONS) as [OrderStatus, ...OrderStatus[]])
const orderPaymentState = z.enum(['unpaid', 'paid', 'partially_refunded', 'refunded'])
const inventoryStatus = z.enum(['in_stock', 'low_stock', 'out_of_stock'])
const isoDateTime = z.iso.datetime({ offset: true })
/** An order date bound: an ISO date (from its UTC midnight) or a date-time with Z or an offset. */
const dateFrom = z.union([z.iso.date(), isoDateTime])
/** A date-only upper bound reaches the day's last millisecond, so dateFrom=dateTo=D is all of D. */
const dateTo = z.union([z.iso.date().transform((d) => `${d}T23:59:59.999Z`), isoDateTime])
const DATE_BOUND =
  'An ISO date (a whole UTC day) or a date-time with seconds and Z or an offset (2026-11-01T09:00:00Z, 2026-11-01T09:00:00+02:00); orders placed on or after dateFrom and on or before dateTo (dateFrom=dateTo=2026-11-01 is all of 1 November, UTC).'
/** A shipping postcode's start: something other than spaces. */
const postcodePrefix = z
  .string()
  .refine((value) => value.replaceAll(' ', '') !== '', 'postcode needs more than spaces')
/** A two-letter ISO country code in any case, answered upper-cased; UK is read as GB. */
const countryCode = z
  .string()
  .regex(/^[A-Za-z]{2}$/, 'country takes a two-letter ISO code')
  .transform((code) => (code.toUpperCase() === 'UK' ? 'GB' : code.toUpperCase()))
/** A detail read as the event log folds it at `at`. */
const asOfQuery = z.object({ at: queryValue })
const historyQuery = z.object({ cursor: queryValue, limit: queryValue })

const idParams = z.object({ id })
const orderIdParams = idParams
const variantIdParams = z.object({ variantId: id })
const orderNumberParams = z.object({ orderNumber: id })
const settingParams = z.object({ slot: id, path: id })

const addressFields = z.object({
  firstName: z.string(),
  lastName: z.string(),
  company: z.string().optional(),
  addressLine1: z.string().min(1),
  addressLine2: z.string().optional(),
  city: z.string(),
  region: z.string(),
  postalCode: z.string(),
  /** Read in any case with spaces around it and passed on as the code, so the tax and shipping tables match it. */
  country: z
    .string()
    .trim()
    .toUpperCase()
    .refine(isCountryCode, 'country takes an ISO 3166-1 two-letter code, such as "GB"'),
  phone: z.string().optional(),
})

/** What the tax table reads as a US state: its code or its name, in any case with spaces around it. */
const US_REGIONS = new Set(
  Object.entries(US_STATES).flatMap(([code, name]) => [code, name.toUpperCase()]),
)

/** A US address names a state the tax table can place; its region is passed on as sent. */
function usRegion(a: { country: string; region: string }, ctx: z.RefinementCtx): void {
  if (a.country !== 'US' || US_REGIONS.has(a.region.trim().toUpperCase())) return
  ctx.addIssue({
    code: 'custom',
    path: ['region'],
    message: 'a US region is a state\'s two-letter code or name, such as "CA"',
  })
}

const address = addressFields.superRefine(usRegion)

const money = z.number().int()
const productStatus = z.enum(['draft', 'active', 'archived'])
const productMedia = z.object({ url: z.string(), altText: z.string(), position: z.number() })
const variantDimensions = z.object({
  lengthMm: z.number().optional(),
  widthMm: z.number().optional(),
  heightMm: z.number().optional(),
})
/** A variant's GTIN as sent; '' clears it. */
const gtin = z
  .string()
  .trim()
  .refine(
    (v) => v === '' || isGtin(v),
    'a GTIN is 8, 12, 13 or 14 digits ending in its check digit',
  )
/** Whole grams; null when the variant has none and is rated at the store's default weight. */
const WEIGHT_ISSUE = 'a weight is whole grams from 0 to 1,000,000'
const weightGrams = z
  .number({ error: WEIGHT_ISSUE })
  .int(WEIGHT_ISSUE)
  .min(0, WEIGHT_ISSUE)
  .max(1_000_000, WEIGHT_ISSUE)
  .nullable()
  .optional()
const productVariant = z.object({
  id: z.string().optional(),
  sku: z.string(),
  name: z.string(),
  priceMinor: money,
  compareAtPriceMinor: money.nullable().optional(),
  weightGrams,
  dimensions: variantDimensions.nullable().optional(),
  stock: z.number().int(),
  lowStockThreshold: z.number().int().optional(),
  options: z.array(z.object({ name: z.string(), value: z.string() })),
  status: z.enum(['active', 'inactive']).optional(),
  gtin: gtin.nullable().optional(),
})
/** A variant's prices, GTIN and weight in a product update: each omitted keeps the stored one; null clears a
 *  compare-at price, GTIN or weight, and a price is never null. */
const variantPrices = z.object({
  id,
  priceMinor: money.min(0).optional(),
  compareAtPriceMinor: money.min(0).nullable().optional(),
  gtin: gtin.nullable().optional(),
  weightGrams,
})
const productFields = {
  description: z.string().optional(),
  shortDescription: z.string().optional(),
  status: productStatus.optional(),
  type: z.enum(['simple', 'variable']).optional(),
  taxCode: z.string().trim().min(1).max(64).nullable().optional(),
  seoTitle: z.string().optional(),
  seoDescription: z.string().optional(),
  media: z.array(productMedia).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  brand: z.string().trim().max(120).optional(),
  categoryIds: z.array(z.string()).optional(),
}

const noteBody = z.object({ body: z.string().min(1) })
/** A refresh token in the body, or none: the cookie carries it for a browser. */
const optionalRefresh = z.object({ refreshToken: z.string().optional() }).optional()

export const routeSchemas: Record<string, RouteSchema> = {
  // Auth
  'POST /api/auth/register': {
    name: 'auth.register',
    tool: false,
    command: 'customer.register',
    description:
      'Create a customer account. Where sign-ups are confirmed by email, answers 202 "check your email" for every address and signs nobody in; otherwise creates the account and signs it in (201).',
    body: z.object({
      email: z.string().min(1),
      password: z.string().min(1),
      firstName: z.string().optional(),
      lastName: z.string().optional(),
      phone: z.string().optional(),
    }),
  },
  'POST /api/auth/login': {
    name: 'auth.login',
    tool: false,
    command: null,
    description: 'Sign a customer in with email and password.',
    body: z.object({ email: z.string().min(1), password: z.string().min(1) }),
  },
  'POST /api/auth/refresh': {
    name: 'auth.refresh',
    tool: false,
    command: null,
    description: 'Exchange a refresh token for a new access token.',
    body: optionalRefresh,
  },
  'POST /api/auth/logout': {
    name: 'auth.logout',
    tool: false,
    command: null,
    description: 'Revoke the refresh token and clear its cookie.',
    body: optionalRefresh,
  },
  'POST /api/auth/forgot-password': {
    name: 'auth.forgotPassword',
    tool: false,
    command: 'customer.requestPasswordReset',
    description: 'Mail a password reset link to the account with this email, if there is one.',
    body: z.object({ email: z.string().min(1) }),
  },
  'POST /api/auth/verify-email': {
    name: 'auth.verifyEmail',
    tool: false,
    command: 'customer.verifyEmail',
    description: "Confirm a sign-up's email with its mailed link's token and sign the customer in.",
    body: z.object({ token: z.string().min(1) }),
  },
  'POST /api/auth/resend-verification': {
    name: 'auth.resendVerification',
    tool: false,
    command: 'customer.resendVerification',
    description:
      'Mail the confirmation link again to a sign-up with this email waiting to confirm, if there is one.',
    body: z.object({ email: z.string().min(1) }),
  },
  'POST /api/auth/reset-password': {
    name: 'auth.resetPassword',
    tool: false,
    command: 'customer.resetPassword',
    description: "Set a password with a reset link's token and sign the customer in.",
    body: z.object({ token: z.string().min(1), password: z.string().min(1) }),
  },
  'PATCH /api/customers/me/password': {
    name: 'customers.changePassword',
    tool: false,
    command: 'customer.changePassword',
    description: "Change the signed-in customer's password, ending every other session.",
    body: z.object({ currentPassword: z.string().min(1), newPassword: z.string().min(1) }),
  },
  'GET /api/customers/me/sessions': {
    name: 'customers.sessions',
    tool: false,
    description:
      "List the devices the signed-in customer is signed in on: each one's device, sign-in time and last activity, and which is this one.",
  },
  'DELETE /api/customers/me/sessions/:id': {
    name: 'customers.endSession',
    tool: false,
    command: 'customer.endSession',
    description:
      "Sign one of the signed-in customer's devices out; ending this device's own session also clears its cookies.",
    params: idParams,
  },
  'DELETE /api/customers/me/sessions': {
    name: 'customers.endAllSessions',
    tool: false,
    command: 'customer.endAllSessions',
    description:
      "Sign the signed-in customer out on every device, this one included, and clear this one's cookies.",
  },

  // Store
  'GET /api/capabilities': {
    name: 'capabilities.get',
    description:
      'What the store can do, for a storefront: payments client half, search, reviews and shipping capabilities, sort keys and whether email delivers.',
  },

  // Catalogue
  'GET /api/categories': {
    name: 'categories.list',
    description: 'List the store categories in display order.',
  },
  'GET /api/categories/:slug': {
    name: 'categories.get',
    tool: false,
    description:
      'Get one category by slug, with its SEO title, SEO description and buying guide, for its storefront page.',
    params: z.object({ slug: id }),
  },
  'GET /api/products/search': {
    name: 'products.search',
    description:
      'Search the products the storefront lists by words (q is required), in relevance order, with the total and the category facet; to list a category without words, use products_list.',
    query: z.object({
      q: z
        .string()
        .trim()
        .min(1, 'q needs words to search for')
        .describe('The words to search for; required, not blank.'),
      limit: queryValue.describe('How many to answer: 20 by default, at most 100.'),
      cursor: queryValue.describe('The nextCursor of the previous page.'),
      category: queryValue.describe('A category slug, to search within that category.'),
      origin: z
        .enum(['page'])
        .optional()
        .describe('Marks the search page’s own request, which a miss counts from; leave it out.'),
    }),
  },
  'GET /api/products': {
    name: 'products.list',
    description:
      'List products, optionally in one category, in one of the sort orders (default newest).',
    query: z.object({
      limit: queryValue,
      cursor: queryValue,
      category: queryValue,
      sort: z.enum(PRODUCT_SORT_KEYS).optional(),
    }),
  },
  'GET /api/products/:slug': {
    name: 'products.get',
    description: 'Get one product by slug.',
    params: z.object({ slug: id }),
  },
  'GET /api/products/:id/reviews': {
    name: 'products.reviews',
    description: 'List the published reviews of a product.',
    params: idParams,
    query: z.object({ limit: queryValue, cursor: queryValue }),
  },

  // Reviews
  'POST /api/reviews': {
    name: 'reviews.submit',
    command: 'review.submit',
    description:
      'Review a product as the signed-in customer: a rating of 1 to 5, a title and a body. The review waits for moderation, and is marked verified when the customer bought the product.',
    // Strict: the reviewer, the order and whether it is verified come from the session, never the body.
    body: z
      .object({
        productId: id,
        rating: z.number().int().min(1).max(5),
        title: z.string().trim().max(120).default(''),
        body: z.string().trim().min(1).max(2000),
      })
      .strict(),
  },

  // Back-in-stock and price-drop alerts
  'POST /api/alerts/subscribe': {
    name: 'alerts.subscribe',
    command: 'alert.subscribe',
    description:
      'Ask to be emailed when a variant is back in stock (`back_in_stock`) or when its price drops (`price_drop`); a confirmation email is sent first.',
    body: z.object({
      email: z.string().trim().max(254).email(),
      variantId: id,
      kind: z.enum(['back_in_stock', 'price_drop']),
      // Any string reaches the allowlist check, which answers `alerts.origin_not_allowed`.
      linkOrigin: z.string().optional(),
    }),
  },
  'POST /api/alerts/confirm': {
    name: 'alerts.confirm',
    command: 'alert.confirm',
    description: 'Confirm an alert subscription with the token from its confirmation email.',
    body: z.object({ token: z.string().min(1) }),
  },
  'POST /api/alerts/unsubscribe': {
    name: 'alerts.unsubscribe',
    command: 'alert.unsubscribe',
    description: 'Stop an alert with the unsubscribe token from any of its emails.',
    body: z.object({ token: z.string().min(1) }),
  },

  // Newsletter: kept from agents, since consent is the shopper's own act and no agent needs the list
  'POST /api/newsletter/subscribe': {
    name: 'newsletter.subscribe',
    tool: false,
    command: 'newsletter.subscribe',
    description: "Ask to join the store's newsletter list; a confirmation email is sent first.",
    // The download's file is written unescaped: an address this accepts holds no comma, quote or `=`.
    body: z.object({ email: z.string().trim().max(254).email() }),
  },
  'POST /api/newsletter/confirm': {
    name: 'newsletter.confirm',
    tool: false,
    command: 'newsletter.confirm',
    description: 'Confirm a newsletter subscription with the token from its confirmation email.',
    body: z.object({ token: z.string().min(1) }),
  },
  'POST /api/newsletter/unsubscribe': {
    name: 'newsletter.unsubscribe',
    tool: false,
    command: 'newsletter.unsubscribe',
    description:
      'Leave the newsletter list with the unsubscribe token from its confirmation email.',
    body: z.object({ token: z.string().min(1) }),
  },

  // Cart
  'GET /api/cart': {
    name: 'cart.get',
    handles: cartHandle,
    description: 'Get the current cart, creating one when there is none.',
  },
  'POST /api/cart/items': {
    name: 'cart.addItem',
    handles: cartHandle,
    command: null,
    description: 'Add a quantity of a variant to the cart.',
    // Strict: an unknown key (`quantity`) is refused rather than stripped, which would add 1.
    body: z
      .object({ variantId: id, qty: z.number().int().min(1).max(CART_LINE_MAX_QTY).optional() })
      .strict(),
  },
  'PATCH /api/cart/items/:variantId': {
    name: 'cart.updateItem',
    handles: cartHandle,
    command: null,
    description: 'Set the quantity of a variant in the cart.',
    params: variantIdParams,
    body: z.object({ qty: z.number().int().min(0).max(CART_LINE_MAX_QTY) }).strict(),
  },
  'DELETE /api/cart/items/:variantId': {
    name: 'cart.removeItem',
    handles: cartHandle,
    command: null,
    description: 'Remove a variant from the cart.',
    params: variantIdParams,
  },
  'DELETE /api/cart': {
    name: 'cart.clear',
    handles: cartHandle,
    command: null,
    description: 'Remove every item from the cart.',
  },
  'POST /api/cart/codes': {
    name: 'cart.addCode',
    handles: cartHandle,
    command: null,
    description: 'Add a discount code to the cart.',
    body: z.object({ code: z.string() }),
  },
  'DELETE /api/cart/codes/:code': {
    name: 'cart.removeCode',
    handles: cartHandle,
    command: null,
    description: 'Remove a discount code from the cart.',
    params: z.object({ code: z.string() }),
  },

  // Checkout and orders
  'POST /api/checkout': {
    name: 'checkout.begin',
    handles: cartHandle,
    command: 'checkout.place',
    description: 'Place an order for the cart and start its payment.',
    body: z.object({
      email: z.string().min(1),
      billingAddress: address,
      shippingAddress: address,
      notes: z.string().optional(),
      expectedTotalMinor: z.number().int().nonnegative().optional(),
      shippingOptionId: z.string().min(1).max(64).optional(),
    }),
  },
  'POST /api/checkout/quote': {
    name: 'checkout.quote',
    handles: cartHandle,
    command: null,
    description:
      'Price the cart for a shipping address and a delivery option: the options offered there, the one the totals use, and the totals with discount, shipping and tax. Send its shippingOptionId and totals.totalMinor as expectedTotalMinor to checkout.begin.',
    body: z.object({
      shippingAddress: address,
      shippingOptionId: z.string().min(1).max(64).optional(),
      email: z.string().min(1).optional(),
    }),
  },
  'GET /api/orders': {
    name: 'orders.list',
    description: "List the signed-in customer's orders.",
  },
  'GET /api/orders/:orderNumber': {
    name: 'orders.get',
    description:
      "Get one order by its number, with a key that opens it in the x-nymbal-order-key header (an expired key with the order's email in x-nymbal-order-email) or as the order's signed-in customer.",
    params: orderNumberParams,
  },
  'POST /api/orders/link': {
    name: 'orders.requestLink',
    command: 'order.requestLink',
    description:
      "Email the order's link again to the order's own email; the answer is the same whether or not the number and email matched an order.",
    body: z.object({
      orderNumber: z.string().trim().min(1).max(64),
      email: z.string().trim().min(1).max(254),
    }),
  },

  // Recently viewed: the viewer is the bearer's customer or the visitor cookie's, never one the request names.
  'POST /api/recently-viewed': {
    name: 'recentlyViewed.record',
    tool: false,
    command: null,
    description: 'Record that the shopper viewed a product.',
    body: z.object({ productId: id }),
  },
  'GET /api/recently-viewed': {
    name: 'recentlyViewed.list',
    tool: false,
    description: "List the shopper's recently viewed products, newest first.",
  },

  // Customer account
  'GET /api/customers/me': {
    name: 'customers.me',
    description: "Get the signed-in customer's profile.",
  },
  'PATCH /api/customers/me': {
    name: 'customers.updateMe',
    command: 'customer.update',
    description: "Update the signed-in customer's name or phone.",
    body: z.object({
      firstName: z.string().optional(),
      lastName: z.string().optional(),
      phone: z.string().optional(),
    }),
  },
  'GET /api/customers/me/addresses': {
    name: 'customers.addresses',
    description: "List the signed-in customer's saved addresses.",
  },
  'POST /api/customers/me/addresses': {
    name: 'customers.addAddress',
    command: 'customer.addAddress',
    description: 'Save an address for the signed-in customer.',
    body: addressFields
      .extend({
        isDefaultBilling: z.boolean().optional(),
        isDefaultShipping: z.boolean().optional(),
      })
      .superRefine(usRegion),
  },
  'DELETE /api/customers/me/addresses/:id': {
    name: 'customers.removeAddress',
    command: 'customer.removeAddress',
    description: "Delete one of the signed-in customer's saved addresses.",
    params: idParams,
  },

  // Admin: session and overview
  'GET /api/admin/me': {
    name: 'admin.me',
    description: 'Get the signed-in admin and the store it administers.',
  },
  'GET /api/admin/settings': {
    name: 'admin.settings.list',
    agents: { assistant: false },
    description:
      "List each slot's provider and the fields it lets Settings fill: where each is set from, and no secret value.",
  },
  'PUT /api/admin/settings/:slot/:path': {
    name: 'admin.settings.put',
    command: 'settings.put',
    // A proposal keeps its arguments in plain text, and this value may be a secret.
    tool: false,
    description:
      'Save a value for a field the config and environment leave unset; it applies at the next start.',
    params: settingParams,
    body: z.object({ value: z.string().min(1) }),
  },
  'DELETE /api/admin/settings/:slot/:path': {
    name: 'admin.settings.delete',
    command: 'settings.delete',
    // Like saving a value, clearing one is a person's act in Settings, never an agent's.
    tool: false,
    description: 'Clear the saved value of a field; it applies at the next start.',
    params: settingParams,
  },
  'GET /api/admin/dashboard': {
    name: 'admin.dashboard',
    personal: ALL_PERSONAL,
    description: "Today's order figures, recent orders and low stock.",
  },
  'GET /api/admin/reports': {
    name: 'admin.reports.get',
    description:
      'Sales, conversion, top products, zero-result searches and stock runway over store days. Money totals run through `to` (today by default) and include today so far, marked partial. Rates, the funnel, top products, zero-result searches (unless `to` is named) and stock runway count closed days only; each section’s window gives its days. Quote the basis with a rate; never divide fields yourself. Money is in minor units of the row’s currency. Ask with grain=day for a series; for a long range or a busy store, narrow the range.',
    query: z.object({
      from: z.iso
        .date()
        .optional()
        .describe(
          'First store day, YYYY-MM-DD; 30 days before `to` by default, 6 with grain=hour.',
        ),
      to: z.iso.date().optional().describe('Last store day, YYYY-MM-DD; today by default.'),
      grain: z.enum(['day', 'hour']).optional().describe('Asks for a series by day or hour.'),
      limit: queryValue.describe(
        'How many of each list to answer: 10 by default, at most 50; a large limit on a busy store may be cut.',
      ),
    }),
  },
  // Admin: the heartbeat's runs and the store's notifications, and a test of the channels. A person's screen.
  'GET /api/admin/heartbeat': {
    name: 'admin.heartbeat.get',
    tool: false,
    description:
      'What the heartbeat recorded: each check with its newest run and when it last passed, the newest 100 runs and the newest 50 notifications with how each channel took them, whether the heartbeat is on, and the configured channels.',
  },
  'POST /api/admin/notifications/test': {
    name: 'admin.notifications.test',
    command: 'notification.test',
    // A channel can hold the send for its whole bound: it must not hold the key's transaction meanwhile.
    provider: true,
    tool: false,
    description:
      'Send one test notification to every configured channel and answer how each took it. Writes no notification.',
  },
  'GET /api/admin/search': {
    name: 'admin.search',
    personal: ALL_PERSONAL,
    description: `Find orders, products and customers by one term, at most ${SEARCH_LIMIT} of each; for more, use the list tool of that kind.`,
    query: z.object({ q: queryValue }),
  },

  // Admin: orders
  'GET /api/admin/orders': {
    name: 'admin.orders.list',
    personal: ALL_PERSONAL,
    summary: 'order',
    record: 'order',
    description:
      'List orders, newest first (50 by default, at most 200; page with offset), with total, the number of orders every filter matches. Each order carries its number, status, email, addresses, totalMinor, capturedMinor and refundedMinor. Revenue is the money kept: capturedMinor less refundedMinor (keptMinor where an order carries it); totalMinor includes orders not yet paid. Filter by status for where the goods are and by payment for the money: a refund changes payment, never status.',
    query: z.object({
      status: orderStatus
        .describe(
          'Where the goods are, one of: pending (awaiting payment), confirmed, processing, shipped, delivered, cancelled. A refunded order keeps its status: use payment to find it.',
        )
        .optional(),
      payment: orderPaymentState
        .optional()
        .describe(
          'Where the money stands, one of: unpaid, paid, partially_refunded, refunded. Combines with status.',
        ),
      dateFrom: dateFrom.describe(DATE_BOUND).optional(),
      dateTo: dateTo.describe(DATE_BOUND).optional(),
      customer: queryValue.describe(
        'A customer id or an email (also finds orders placed as a guest with that email).',
      ),
      q: queryValue.describe(
        'Part of the order number or the email only; for a postcode use postcode, for a country use country; names and products are not searched.',
      ),
      postcode: postcodePrefix
        .describe(
          'The start of the shipping postcode, case and spaces ignored: SW1 matches SW1A 1AA and SW1V 3LP (and SW10 to SW19); send the letter too (SW1A) to narrow.',
        )
        .optional(),
      country: countryCode
        .describe(
          'The shipping country as a two-letter ISO code: GB for the United Kingdom, DE for Germany, US for the United States.',
        )
        .optional(),
      source: queryValue.describe(
        'Only synthetic: the heartbeat checks, placed and cancelled at once, which the list otherwise leaves out.',
      ),
      ...pagingOf(50, 200),
    }),
  },
  'GET /api/admin/orders/:orderNumber': {
    name: 'admin.orders.get',
    personal: ALL_PERSONAL,
    record: 'order',
    description:
      'Get one order with its status history; with `at`, the order as the event log folds it at that time.',
    params: orderNumberParams,
    query: asOfQuery,
  },
  'GET /api/admin/orders/:id/history': {
    name: 'admin.orders.history',
    description: "List an order's changes from the event log, newest first.",
    params: orderIdParams,
    query: historyQuery,
  },
  'POST /api/admin/orders/:id/confirm': {
    name: 'admin.orders.confirm',
    personal: ALL_PERSONAL,
    command: 'order.confirm',
    description:
      'Move a paid order to confirmed; an unpaid order is refused (record its payment instead).',
    params: orderIdParams,
  },
  'POST /api/admin/orders/:id/process': {
    name: 'admin.orders.process',
    personal: ALL_PERSONAL,
    command: 'order.process',
    description: 'Move a confirmed order to processing.',
    params: orderIdParams,
  },
  'POST /api/admin/orders/:id/cancel': {
    name: 'admin.orders.cancel',
    personal: ALL_PERSONAL,
    command: 'order.cancel',
    destructive: true,
    description: 'Cancel an order nothing was captured for, with an optional reason.',
    params: orderIdParams,
    body: z.object({ reason: z.string().optional() }).optional(),
  },
  'POST /api/admin/orders/:id/mark-paid': {
    name: 'admin.orders.markPaid',
    personal: ALL_PERSONAL,
    command: 'order.markPaid',
    provider: true,
    description:
      "Record a payment of the order's total taken outside the store, confirming the order.",
    params: orderIdParams,
    body: z.object({ note: z.string().optional() }).optional(),
  },
  'POST /api/admin/orders/:id/mark-delivered': {
    name: 'admin.orders.markDelivered',
    personal: ALL_PERSONAL,
    command: 'order.markDelivered',
    description: 'Move a shipped order to delivered.',
    params: orderIdParams,
  },
  'POST /api/admin/orders/:id/ship': {
    name: 'admin.orders.ship',
    personal: ALL_PERSONAL,
    command: 'order.ship',
    description: 'Mark an order shipped with its tracking number and carrier.',
    params: orderIdParams,
    body: z.object({ trackingNumber: z.string().min(1), carrier: z.string().min(1) }),
  },
  'POST /api/admin/orders/:id/refund': {
    name: 'admin.orders.refund',
    personal: ALL_PERSONAL,
    command: 'order.refund',
    destructive: true,
    provider: true,
    description:
      'Refund part or all of what an order captured, through the payments provider. A repeated requestId answers the refund it made and moves no money.',
    params: orderIdParams,
    body: z.object({
      amountMinor: money.positive(),
      reason: z.string().optional(),
      requestId: z.string().uuid().optional(),
      variantId: z
        .string()
        .min(1)
        .optional()
        .describe(
          'The variant of the order line this refund is for. Leave it out for a refund not tied to one product, such as shipping.',
        ),
    }),
  },
  'GET /api/admin/orders/:id/timeline': {
    name: 'admin.orders.timeline',
    description: "List an order's status history.",
    params: orderIdParams,
  },
  'GET /api/admin/orders/:id/notes': {
    name: 'admin.orders.notes',
    description: "List an order's internal notes.",
    params: orderIdParams,
  },
  'POST /api/admin/orders/:id/notes': {
    name: 'admin.orders.addNote',
    command: 'order.addNote',
    description: 'Add an internal note to an order.',
    params: orderIdParams,
    body: noteBody,
  },
  'POST /api/admin/orders/:id/resend-confirmation': {
    name: 'admin.orders.resendConfirmation',
    personal: ['email'],
    command: 'order.resendConfirmation',
    description: "Resend an order's confirmation email.",
    params: orderIdParams,
  },

  // Admin: products
  'GET /api/admin/products': {
    name: 'admin.products.list',
    summary: 'product',
    description: 'List products, filtered by status, or by part of the name or slug.',
    query: z.object({
      status: productStatus.describe('draft, active or archived.').optional(),
      q: queryValue.describe("Part of the product's name or slug."),
      ...pagingOf(50, 200),
    }),
  },
  'POST /api/admin/products': {
    name: 'admin.products.create',
    command: 'product.create',
    description:
      'Create a product with its variants. From a name and a price alone, propose a draft: a slug of the name in lowercase words joined by hyphens, status draft unless the merchant asks for another, and one variant named Default with a sku you choose, priceMinor, stock 0 and options [].',
    body: z.object({
      slug: z.string().min(1),
      name: z.string().min(1),
      ...productFields,
      variants: z.array(productVariant).optional(),
    }),
  },
  'GET /api/admin/products/:id': {
    name: 'admin.products.get',
    description:
      'Get one product by an id or slug a tool result gave; never guess a slug from a name: find the product with admin_products_list q=<name> first. With `at`, the product as the event log folds it at that time.',
    params: idParams,
    query: asOfQuery,
  },
  'GET /api/admin/products/:id/history': {
    name: 'admin.products.history',
    description: "List a product's changes from the event log, newest first.",
    params: idParams,
    query: historyQuery,
  },
  'PATCH /api/admin/products/:id': {
    name: 'admin.products.update',
    command: 'product.update',
    description:
      "Update a product's fields (taxCode: what it is taxed as, null for the standard rate) and its variants' prices, GTINs and weights; a variant left out keeps them, and stock moves only through inventory.",
    params: idParams,
    body: z.object({
      name: z.string().optional(),
      ...productFields,
      variants: z.array(variantPrices).optional(),
    }),
  },
  'DELETE /api/admin/products/:id': {
    name: 'admin.products.delete',
    command: 'product.delete',
    destructive: true,
    description:
      'Delete a product and all its variants. There is no undelete; to take it off the storefront and keep the record, unpublish or archive it.',
    params: idParams,
  },
  'POST /api/admin/products/:id/publish': {
    name: 'admin.products.publish',
    command: 'product.publish',
    description: 'Make a product visible in the store.',
    params: idParams,
  },
  'POST /api/admin/products/:id/unpublish': {
    name: 'admin.products.unpublish',
    command: 'product.unpublish',
    description:
      'Set a product back to draft, which hides it from the storefront; publish makes it visible again.',
    params: idParams,
  },
  'POST /api/admin/products/:id/archive': {
    name: 'admin.products.archive',
    command: 'product.archive',
    destructive: true,
    description:
      'Set a product to archived: it leaves the storefront and its record and variants are kept.',
    params: idParams,
  },
  'POST /api/admin/products/:id/duplicate': {
    name: 'admin.products.duplicate',
    command: 'product.duplicate',
    description: 'Copy a product as a draft, with no stock.',
    params: idParams,
  },
  'POST /api/admin/products/:id/enhance': {
    name: 'admin.products.enhance',
    tool: false,
    command: null,
    description: 'Suggest copy for one product field with the AI adapter.',
    params: idParams,
    body: z.object({
      field: z.enum(['description', 'alt', 'title', 'seoDescription']),
      context: z.record(z.string(), z.string()).optional(),
    }),
  },

  // Admin: inventory
  'GET /api/admin/inventory': {
    name: 'admin.inventory.list',
    description: 'List variant stock, most urgent first.',
    query: z.object({
      status: inventoryStatus.describe('in_stock, low_stock or out_of_stock.').optional(),
      q: queryValue.describe('Part of the SKU or the product name.'),
      ...pagingOf(100, 500),
    }),
  },
  'POST /api/admin/inventory/:variantId/adjust': {
    name: 'admin.inventory.adjust',
    command: 'inventory.adjust',
    description:
      "Change a variant's stock by delta, not to it: 5 adds five, -5 takes five away. One that would leave stock below zero is refused. Answers the new quantity.",
    params: variantIdParams,
    body: z.object({
      delta: z.number().int(),
      reason: z.enum([
        'sale',
        'return',
        'manual',
        'import',
        'reservation-commit',
        'reservation-release',
      ]),
    }),
  },
  'GET /api/admin/inventory/:variantId/history': {
    name: 'admin.inventory.history',
    description: "List a variant's stock adjustments.",
    params: variantIdParams,
  },

  // Admin: customers
  'GET /api/admin/customers': {
    name: 'admin.customers.list',
    personal: ALL_PERSONAL,
    record: 'customer',
    description: 'List customers, by part of an email or name.',
    query: z.object({
      q: queryValue.describe('Part of the email, first name or last name.'),
      sort: queryValue.describe(
        'orderCount or totalSpentMinor, then :asc or :desc; totalSpentMinor:desc by default.',
      ),
      ...pagingOf(CUSTOMERS_PAGE, CUSTOMERS_PAGE_MAX),
    }),
  },
  'GET /api/admin/newsletter': {
    name: 'admin.newsletter.list',
    tool: false,
    description:
      'List every confirmed newsletter subscriber who has not left, the latest confirmed first.',
  },
  'GET /api/admin/customers/:id': {
    name: 'admin.customers.get',
    personal: ALL_PERSONAL,
    record: 'customer',
    description:
      'Get one customer with order statistics; with `at`, the customer as the event log folds it at that time.',
    params: idParams,
    query: asOfQuery,
  },
  'GET /api/admin/customers/:id/history': {
    name: 'admin.customers.history',
    personal: ['phone', 'address'],
    description: "List a customer's changes from the event log, newest first.",
    params: idParams,
    query: historyQuery,
  },
  'GET /api/admin/customers/:id/orders': {
    name: 'admin.customers.orders',
    personal: ALL_PERSONAL,
    summary: 'order',
    record: 'order',
    description:
      'List the orders a customer placed while signed in. Orders placed as a guest with the same email are not here: find them with admin_orders_list customer=<email>.',
    params: idParams,
  },
  'POST /api/admin/customers/:id/notes': {
    name: 'admin.customers.addNote',
    command: 'customer.addNote',
    description: 'Add an internal note to a customer.',
    params: idParams,
    body: noteBody,
  },

  'POST /api/admin/customers/:id/send-verification': {
    name: 'admin.customers.sendVerification',
    command: 'customer.sendVerification',
    description:
      'Mail a new confirmation link to a customer whose email is waiting to be confirmed; the older link stops working.',
    params: idParams,
  },
  'POST /api/admin/customers/:id/mark-verified': {
    name: 'admin.customers.markVerified',
    personal: ALL_PERSONAL,
    record: 'customer',
    command: 'customer.markVerified',
    description:
      "Mark a customer's email confirmed, so their password signs in; their confirmation link stops working.",
    params: idParams,
  },
  // Admin: the store's admins, who give and take access, so no agent calls them
  'GET /api/admin/admins': {
    name: 'admin.admins.list',
    tool: false,
    description: "List the store's admins, the caller marked as you.",
  },
  'POST /api/admin/admins': {
    name: 'admin.admins.add',
    command: 'admin.add',
    tool: false,
    description:
      'Make an address an admin: its password is replaced and it is mailed a link to set a new one.',
    body: z.object({ email: ADMIN_EMAIL }),
  },
  'DELETE /api/admin/admins/:id': {
    name: 'admin.admins.remove',
    command: 'admin.remove',
    tool: false,
    description: 'Take the admin role from another admin and sign them out.',
    params: idParams,
  },
  'GET /api/admin/mail-health': {
    name: 'admin.mailHealth',
    description:
      "The store's sign-up confirmation policy, how many sign-ups in the last 7 days confirmed their email, and a warning when mail may not be arriving.",
  },

  // Admin: promotions
  'GET /api/admin/promotions': {
    name: 'admin.promotions.list',
    tool: false,
    description: 'List promotions, newest first, each with how often it has been used.',
    query: z.object({ limit: queryValue }),
  },
  'POST /api/admin/promotions': {
    name: 'admin.promotions.create',
    command: 'promotion.create',
    tool: false,
    description: 'Create a promotion.',
    body: promotionCreateBody,
  },
  'PATCH /api/admin/promotions/:id': {
    name: 'admin.promotions.update',
    command: 'promotion.update',
    tool: false,
    description: 'Change a promotion.',
    params: idParams,
    body: promotionPatchBody,
  },
  'DELETE /api/admin/promotions/:id': {
    name: 'admin.promotions.delete',
    command: 'promotion.delete',
    tool: false,
    description: 'Delete a promotion no order has used.',
    params: idParams,
  },

  // Admin: categories
  'GET /api/admin/categories': {
    name: 'admin.categories.list',
    tool: false,
    description: 'List every category, ordered by position, then name.',
  },
  'POST /api/admin/categories': {
    name: 'admin.categories.create',
    command: 'category.create',
    tool: false,
    description: 'Create a category, optionally under a parent.',
    body: categoryCreateBody,
  },
  'POST /api/admin/categories/reorder': {
    name: 'admin.categories.reorder',
    command: 'category.reorder',
    tool: false,
    description: "Put one parent's children (parentId null for the top level) in the order of ids.",
    body: z.object({ parentId: z.string().min(1).nullable(), ids: z.array(z.string().min(1)) }),
  },
  'PATCH /api/admin/categories/:id': {
    name: 'admin.categories.update',
    command: 'category.update',
    // The assistant has no tool that reads a category's copy, so it would write a guide blind.
    agents: { assistant: false },
    description:
      "Change a category's name, description, SEO title, SEO description, buying guide, parent or position; its slug does not change. No tool reads a category's current SEO copy or guide, and a guide sent replaces the whole one.",
    params: idParams,
    body: categoryPatchBody,
  },
  'DELETE /api/admin/categories/:id': {
    name: 'admin.categories.delete',
    command: 'category.delete',
    tool: false,
    description:
      'Delete a category: its products leave it, keeping their other categories, and its children move to its parent.',
    params: idParams,
  },

  // Admin: reviews
  'GET /api/admin/reviews': {
    name: 'admin.reviews.pending',
    description:
      "List the reviews of one moderation status, newest first, at most 100, each with its product's name and slug (null when the product was deleted), the rating, title and body.",
    query: z.object({
      status: z
        .enum(['pending', 'approved', 'rejected'])
        .optional()
        .describe(
          'The moderation status to list: pending (the reviews awaiting moderation) by default.',
        ),
    }),
  },
  'POST /api/admin/reviews/:id/moderate': {
    name: 'admin.reviews.moderate',
    command: 'review.moderate',
    description: 'Approve or reject a review.',
    params: idParams,
    body: z.object({ status: z.enum(['approved', 'rejected']) }),
  },

  // Admin: live events
  'POST /api/admin/events/ticket': {
    name: 'admin.events.ticket',
    tool: false,
    command: null,
    description: 'Issue a one-time ticket for the admin event stream.',
  },
  'GET /api/admin/events': {
    name: 'admin.events.stream',
    tool: false,
    description: 'Stream order, payment and inventory events to the admin (SSE).',
    query: z.object({ ticket: queryValue }),
  },

  // Admin: the assistant, which spends the store's AI key, so no agent calls it
  'POST /api/admin/assistant/turns': {
    name: 'admin.assistant.turn',
    tool: false,
    command: null,
    description:
      'Start an assistant turn: keep the conversation for two minutes and issue the one-time ticket that streams its answer.',
    body: z.object({
      messages: z
        .array(
          z
            .object({
              role: z.enum(['user', 'assistant']),
              content: z.string().min(1).max(8_000),
              // Where an earlier answer showed a customer's value, so the next turn masks it again.
              revealed: z
                .array(
                  z.object({
                    start: z.number().int().min(0),
                    end: z.number().int(),
                    kind: z.enum(ASSISTANT_MASK_FIELDS),
                  }),
                )
                .max(200)
                .optional(),
            })
            .superRefine((turn, ctx) => {
              if (turn.revealed === undefined) return
              if (turn.role === 'user') {
                ctx.addIssue({
                  code: 'custom',
                  message: 'only an assistant turn has revealed spans',
                })
                return
              }
              let last = 0
              for (const span of turn.revealed) {
                if (span.start < last || span.end <= span.start || span.end > turn.content.length) {
                  ctx.addIssue({
                    code: 'custom',
                    message: 'revealed spans lie within the content, in order and apart',
                  })
                  return
                }
                last = span.end
              }
            }),
        )
        .min(1)
        .max(40)
        .refine((turns) => turns[0]?.role === 'user' && turns.at(-1)?.role === 'user', {
          message: 'the first and the last turn are the user’s',
        }),
      // The admin's own path characters; the prompt names only the route the path matches (assistant/loop.ts).
      page: z
        .string()
        .max(200)
        .regex(/^\/[A-Za-z0-9/_.-]*$/)
        .optional(),
    }),
  },
  'GET /api/admin/assistant/turns/:id/stream': {
    name: 'admin.assistant.stream',
    tool: false,
    description: "Stream an assistant turn's answer, its tool steps and its proposals (SSE).",
    params: idParams,
    query: z.object({ ticket: queryValue }),
  },

  // Admin: activity (the audit trail)
  'GET /api/admin/activity': {
    name: 'admin.activity.list',
    description:
      'The audit trail of admin and agent commands (such as order.refund or product.update), newest first, filtered, a page at a time; for the current state of an order or product, read it directly.',
    query: z.object({
      actor: queryValue,
      command: queryValue,
      subject: queryValue,
      correlation: queryValue,
      outcome: queryValue,
      since: queryValue,
      until: queryValue,
      cursor: queryValue,
      limit: queryValue,
    }),
  },
  'GET /api/admin/activity/export': {
    name: 'admin.activity.export',
    tool: false,
    description: 'Export audit entries oldest first as NDJSON.',
    query: z.object({ since: queryValue, until: queryValue, correlation: queryValue }),
  },

  // Admin: proposals (agent writes a person decides). Agents read them; only a person approves or rejects.
  'GET /api/admin/proposals': {
    name: 'admin.proposals.list',
    personal: ALL_PERSONAL,
    description:
      'List agent proposals newest first, a page at a time: status pending, decided or all, and how many are pending.',
    query: z.object({ status: queryValue, cursor: queryValue, limit: queryValue }),
  },
  'GET /api/admin/proposals/:id': {
    name: 'admin.proposals.get',
    personal: ALL_PERSONAL,
    description: 'Get one agent proposal: what it asks, who asked, and how it was decided and ran.',
    params: idParams,
  },
  'POST /api/admin/proposals/:id/approve': {
    name: 'admin.proposals.approve',
    command: 'proposal.approve',
    // Not money: the proposal's own command (a refund among them) must run outside this route's keyed transaction.
    provider: true,
    tool: false,
    description: 'Approve a pending proposal and run its command as the approving admin.',
    params: idParams,
    // `unchanged`: only an import's copy whose product still has the text the copy was written to replace.
    body: z.object({ unchanged: z.boolean().optional() }).optional(),
  },
  'POST /api/admin/proposals/:id/reject': {
    name: 'admin.proposals.reject',
    command: 'proposal.reject',
    tool: false,
    description: 'Reject a pending proposal, with an optional reason.',
    params: idParams,
    body: z.object({ reason: z.string().max(500).optional() }),
  },

  'GET /api/admin/import-copy': {
    name: 'admin.importCopy.list',
    tool: false,
    description:
      "List the copy an import's AI wrote, waiting for approval or decided, newest first, a page at a time.",
    query: z.object({ status: queryValue, cursor: queryValue, limit: queryValue }),
  },

  // Admin: the night shift's insights. Agents read the open list; only a person dismisses one.
  'GET /api/admin/insights': {
    name: 'admin.insights.list',
    description:
      "List the open insights the night shift found in the store's own figures, most serious first, then the newest night: each a sentence, its severity and the figures behind it. A dismissed insight is not listed.",
  },
  'POST /api/admin/insights/:id/dismiss': {
    name: 'admin.insights.dismiss',
    command: 'insight.dismiss',
    tool: false,
    description:
      'Dismiss an open insight: it leaves the brief and its subject is not raised again for 7 days.',
    params: idParams,
  },

  // Webhooks
  'POST /api/webhooks/:adapter': {
    name: 'webhooks.receive',
    tool: false,
    // The route opens its own audit command: payment.finalize for a payments delivery, webhook.receive otherwise.
    command: null,
    description:
      'Receive a signed delivery from a provider, by its name (stripe always names the payments provider).',
    params: z.object({ adapter: id }),
    // The signature covers the raw bytes, and a malformed event is answered by the handler itself.
    body: z.unknown(),
  },

  // The admin SPA, served when attachHttp is given an admin root (or NYMBAL_ADMIN_DIST is set)
  'GET /admin': {
    name: 'admin.app.redirect',
    tool: false,
    description: 'Redirect to the admin app.',
  },
  'GET /admin/': {
    name: 'admin.app.index',
    tool: false,
    description: 'Serve the admin app.',
  },
  'GET /admin/*': {
    name: 'admin.app.asset',
    tool: false,
    description: 'Serve the admin app and its assets.',
    params: z.object({ '*': z.string().optional() }),
  },
}
