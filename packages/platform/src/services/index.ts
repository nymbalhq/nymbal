import type {
  EmailAdapter,
  Logger,
  PaymentsAdapter,
  ReviewsAdapter,
  SearchAdapter,
} from '@nymbalhq/types'
import type { NymbalConfig } from '@nymbalhq/config'
import type { CommandStore } from '../db/command-store.js'
import type { Repositories } from '../repositories/index.js'
import type { EventPublisher } from '../events/publisher.js'
import { createProductService, type ProductService } from './product-service.js'
import { createCategoryService, type CategoryService } from './category-service.js'
import type { Address, PromotionsAdapter, ShippingAdapter, TaxAdapter } from '@nymbalhq/types'
import { createNativeTaxAdapter } from '../adapters/tax/native-adapter.js'
import { createTaxQuoter, TAX_BOUND_MS } from './tax-quote.js'
import { SHIPPING_BOUND_MS } from './shipping-quote.js'
import { createCartCatalogue, createCartService, type CartService } from './cart-service.js'
import { createCustomerService, type CustomerService } from './customer-service.js'
import { createAuthService, parseDurationToMs, type AuthService } from './auth-service.js'
import { createOrderService, type OrderService } from './order-service.js'
import { createInventoryService, type InventoryService } from './inventory-service.js'
import {
  createCheckoutService,
  type CheckoutService,
  type ManualPayments,
} from './checkout-service.js'
import { createSearchService, type SearchService } from './search-service.js'
import { createRefundService, type RefundService } from './refund-service.js'
import {
  createRecentlyViewedService,
  type RecentlyViewedService,
} from './recently-viewed-service.js'
import { createAlertService, type AlertService } from './alert-service.js'
import { createNewsletterService, type NewsletterService } from './newsletter-service.js'
import { createReviewService, type ReviewService } from './review-service.js'
import {
  createProposalService,
  type ProposalService,
  type ProposalServiceDeps,
} from './proposal-service.js'
import { createImportRemovalService, type ImportRemovalService } from './import-removal-service.js'
import { createInsightService, type InsightService } from './insight-service.js'
import { storePreviewReads } from './proposal-preview.js'
import { legacyUntilOf } from './legacy-passwords.js'
import { createOldPlatformCheck } from './legacy-remote.js'
import { createTaxDocuments, type TaxDocuments } from './tax-documents.js'

export * from './product-service.js'
export * from './category-service.js'
export * from './cart-service.js'
export * from './customer-service.js'
export * from './auth-service.js'
export * from './order-service.js'
export * from './inventory-service.js'
export * from './checkout-service.js'
export * from './search-service.js'
export * from './refund-service.js'
export * from './recently-viewed-service.js'
export * from './alert-service.js'
export * from './newsletter-service.js'
export * from './review-service.js'
export * from './proposal-service.js'
export * from './import-removal-service.js'
export * from './insight-service.js'
export * from './tax-documents.js'
export {
  acceptLegacyHash,
  IMPORTED_NO_PASSWORD,
  isLegacyPasswordHash,
  LEGACY_PASSWORD_PREFIX,
  LEGACY_RECIPES,
  legacyUntilOf,
  legacyWindowOpen,
  type LegacyAcceptance,
  type LegacyMaxCost,
  type LegacyRecipe,
} from './legacy-passwords.js'
export { newAlertToken } from './alert-token.js'
export { sanitizeDescription } from './description.js'

/** A `native` email adapter only logs; any other (`smtp`, a project's own) is taken to reach a mailbox. */
export function emailDelivers(email: EmailAdapter): boolean {
  return email.providerName !== 'native'
}

/**
 * The sign-up policy a store runs: the configured one, else `required` exactly when its mail reaches a mailbox, so a
 * store whose mail only reaches the log never asks for a link nobody can open.
 */
export function resolveVerification(
  configured: 'required' | 'off' | undefined,
  delivers: boolean,
): 'required' | 'off' {
  return configured ?? (delivers ? 'required' : 'off')
}

export interface ServiceRegistry {
  product: ProductService
  category: CategoryService
  cart: CartService
  customer: CustomerService
  auth: AuthService
  order: OrderService
  inventory: InventoryService
  checkout: CheckoutService & ManualPayments
  refund: RefundService
  search: SearchService
  recentlyViewed: RecentlyViewedService
  alert: AlertService
  newsletter: NewsletterService
  review: ReviewService
  proposals: ProposalService
  importRemoval: ImportRemovalService
  insights: InsightService
  taxDocuments: TaxDocuments
}

export interface BuildServicesDeps {
  config: NymbalConfig
  store: CommandStore
  repos: Repositories
  publisher: EventPublisher
  logger: Logger
  payments: PaymentsAdapter
  searchAdapter: SearchAdapter
  email: EmailAdapter
  reviews: ReviewsAdapter
  promotions: PromotionsAdapter
  tax: TaxAdapter
  shipping: ShippingAdapter
  /** The effective JWT secret (`resolveAuthSecret`), not the config's field. */
  jwtSecret: string
  /** The old platform's shared secret, present exactly when `security.auth.legacy.remote` is set. */
  legacyRemoteSecret?: string
  /** Runs a stored proposal through its route: the tool surface `attachHttp` builds. */
  executeProposal: ProposalServiceDeps['execute']
  /** The night shift's clock, which a dismissed insight is stamped with. */
  nightShiftNow?: () => Date
}

export function buildServices(deps: BuildServicesDeps): ServiceRegistry {
  const {
    config,
    store,
    repos,
    publisher,
    logger,
    payments,
    searchAdapter,
    email,
    reviews,
    promotions,
    tax,
    shipping,
    jwtSecret,
    legacyRemoteSecret,
  } = deps
  const { legacy } = config.security.auth
  const authLogger = logger.child({ service: 'auth' })
  const inventory = createInventoryService({
    store,
    repos,
    publisher,
    logger: logger.child({ service: 'inventory' }),
  })
  const orders = createOrderService({
    store,
    repos,
    publisher,
    logger: logger.child({ service: 'order' }),
    orderNumberPrefix: config.commerce.orders.numberPrefix,
    orderNumberStart: config.commerce.orders.numberStart,
  })
  const cart = createCartService({
    store,
    carts: repos.cart,
    publisher,
    logger: logger.child({ service: 'cart' }),
    currency: config.store.currency,
    catalogue: createCartCatalogue(repos),
    pendingOrders: repos.order,
    promotions,
  })
  const { shipFrom, pricesIncludeTax } = config.store
  const { pricing, defaultWeightGrams } = config.commerce.shipping
  const taxLogger = logger.child({ service: 'tax' })
  const checkout = createCheckoutService({
    store,
    repos,
    publisher,
    logger: logger.child({ service: 'checkout' }),
    promotions,
    promotionsOnUnavailable: config.commerce.promotions.onUnavailable,
    tax: createTaxQuoter({
      adapter: tax,
      fallback: createNativeTaxAdapter({ logger: taxLogger, rates: config.commerce.tax.rates }),
      onUnavailable: config.commerce.tax.onUnavailable,
      pricesIncludeTax,
      // The schema leaves an absent optional field out rather than undefined, so the parsed address is an Address.
      ...(shipFrom !== undefined && { shipFrom: shipFrom as Address }),
      boundMs: TAX_BOUND_MS,
      logger: taxLogger,
    }),
    pricesIncludeTax,
    shippingRates: config.commerce.shipping.rates,
    // createApp refuses carrier pricing without a ship-from address or a default weight before building services.
    ...(pricing === 'carrier' && {
      carrier: {
        adapter: shipping,
        shipFrom: shipFrom as Address,
        defaultWeightGrams: defaultWeightGrams as number,
        boundMs: SHIPPING_BOUND_MS,
      },
    }),
    cart,
    orders,
    inventory,
    payments,
    currency: config.store.currency,
    keyLifetimeMs: parseDurationToMs(config.commerce.orders.keyLifetime.checkout),
    ...(config.features.heartbeat &&
      config.heartbeat.store.email !== undefined && {
        heartbeatEmail: config.heartbeat.store.email,
      }),
  })
  const product = createProductService({
    store,
    repos,
    publisher,
    logger: logger.child({ service: 'product' }),
    currency: config.store.currency,
  })
  return {
    product,
    category: createCategoryService({
      repos,
      publisher,
      logger: logger.child({ service: 'category' }),
    }),
    cart,
    customer: createCustomerService({
      repos,
      publisher,
      logger: logger.child({ service: 'customer' }),
    }),
    auth: createAuthService({
      repos,
      publisher,
      logger: authLogger,
      jwtSecret,
      accessTtl: config.security.auth.accessTtl,
      refreshTtl: config.security.auth.refreshTtl,
      verification: resolveVerification(config.security.auth.verification, emailDelivers(email)),
      ...(legacy !== undefined && {
        legacy: {
          until: legacyUntilOf(legacy.until),
          maxCost: legacy.maxCost,
          ...(legacy.remote !== undefined &&
            legacyRemoteSecret !== undefined && {
              remote: createOldPlatformCheck({
                url: legacy.remote.url,
                timeoutMs: legacy.remote.timeoutMs,
                secret: legacyRemoteSecret,
                logger: authLogger,
              }),
            }),
        },
      }),
    }),
    order: orders,
    inventory,
    checkout,
    refund: createRefundService({
      store,
      repos,
      publisher,
      logger: logger.child({ service: 'refund' }),
      payments,
    }),
    search: createSearchService({
      adapter: searchAdapter,
      publisher,
      logger: logger.child({ service: 'search' }),
    }),
    recentlyViewed: createRecentlyViewedService({
      store,
      repos,
      publisher,
      logger: logger.child({ service: 'recently-viewed' }),
    }),
    alert: createAlertService({
      store,
      repos,
      publisher,
      allowedOrigins: [...config.http.cors.allowedOrigins, ...config.http.cors.kitOrigins],
      delivers: () => emailDelivers(email),
    }),
    newsletter: createNewsletterService({
      store,
      repos,
      publisher,
      allowedOrigins: config.http.cors.allowedOrigins,
      delivers: () => emailDelivers(email),
    }),
    review: createReviewService({
      store,
      repos,
      publisher,
      reviews,
      logger: logger.child({ service: 'review' }),
    }),
    proposals: createProposalService({
      store,
      proposals: repos.proposal,
      publisher,
      logger: logger.child({ service: 'proposal' }),
      execute: deps.executeProposal,
      reads: storePreviewReads({ product, repos, currency: config.store.currency }),
    }),
    importRemoval: createImportRemovalService({
      store,
      repos,
      publisher,
      logger: logger.child({ service: 'import-removal' }),
    }),
    insights: createInsightService({
      store,
      insights: repos.insight,
      publisher,
      ...(deps.nightShiftNow !== undefined && { now: deps.nightShiftNow }),
    }),
    taxDocuments: createTaxDocuments({
      store,
      repos,
      tax,
      logger: logger.child({ service: 'tax-documents' }),
    }),
  }
}
