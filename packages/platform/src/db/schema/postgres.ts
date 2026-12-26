import { sql } from 'drizzle-orm'
import {
  pgTable,
  bigint,
  bigserial,
  text,
  integer,
  timestamp,
  jsonb,
  boolean,
  uniqueIndex,
  index,
  primaryKey,
  check,
  customType,
} from 'drizzle-orm/pg-core'

// --- Categories ------------------------------------------------------------

export const categories = pgTable(
  'categories',
  {
    id: text('id').primaryKey(),
    parentId: text('parent_id'),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    seoTitle: text('seo_title').notNull().default(''),
    seoDescription: text('seo_description').notNull().default(''),
    guide: text('guide').notNull().default(''),
    position: integer('position').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (t) => ({
    slugUnique: uniqueIndex('categories_slug_unique').on(t.slug),
    parentIdx: index('categories_parent_idx').on(t.parentId),
  }),
)

// --- Products --------------------------------------------------------------

export const products = pgTable(
  'products',
  {
    id: text('id').primaryKey(),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    shortDescription: text('short_description').notNull().default(''),
    status: text('status', { enum: ['draft', 'active', 'archived'] })
      .notNull()
      .default('draft'),
    type: text('type', { enum: ['simple', 'variable'] })
      .notNull()
      .default('simple'),
    seoTitle: text('seo_title').notNull().default(''),
    seoDescription: text('seo_description').notNull().default(''),
    media: jsonb('media').notNull().default([]),
    metadata: jsonb('metadata').notNull().default({}),
    /** What a tax engine taxes the product's variants as, unless a variant has its own; null for the standard rate. */
    taxCode: text('tax_code'),
    brand: text('brand').notNull().default(''),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (t) => ({
    slugUnique: uniqueIndex('products_slug_unique').on(t.slug),
    statusIdx: index('products_status_idx').on(t.status),
  }),
)

// --- Variants --------------------------------------------------------------

export const variants = pgTable(
  'variants',
  {
    id: text('id').primaryKey(),
    productId: text('product_id').notNull(),
    sku: text('sku').notNull(),
    name: text('name').notNull().default(''),
    priceMinor: integer('price_minor').notNull(),
    compareAtPriceMinor: integer('compare_at_price_minor'),
    weightGrams: integer('weight_grams'),
    dimensions: jsonb('dimensions'),
    stock: integer('stock').notNull().default(0),
    lowStockThreshold: integer('low_stock_threshold').notNull().default(0),
    options: jsonb('options').notNull().default([]),
    status: text('status', { enum: ['active', 'inactive'] })
      .notNull()
      .default('active'),
    taxCode: text('tax_code'),
    gtin: text('gtin'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (t) => ({
    skuUnique: uniqueIndex('variants_sku_unique').on(t.sku),
    productIdx: index('variants_product_idx').on(t.productId),
  }),
)

// --- Product ↔ Category join ----------------------------------------------

export const productCategories = pgTable(
  'product_categories',
  {
    productId: text('product_id').notNull(),
    categoryId: text('category_id').notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.productId, t.categoryId] }),
    categoryIdx: index('product_categories_category_idx').on(t.categoryId),
  }),
)

// --- Customers -------------------------------------------------------------

export const customers = pgTable(
  'customers',
  {
    id: text('id').primaryKey(),
    email: text('email').notNull(),
    passwordHash: text('password_hash').notNull(),
    firstName: text('first_name').notNull().default(''),
    lastName: text('last_name').notNull().default(''),
    phone: text('phone').notNull().default(''),
    addresses: jsonb('addresses').notNull().default([]),
    orderCount: integer('order_count').notNull().default(0),
    totalSpentMinor: integer('total_spent_minor').notNull().default(0),
    metadata: jsonb('metadata').notNull().default({}),
    roles: jsonb('roles').notNull().default(['customer']),
    requiresPasswordReset: boolean('requires_password_reset').notNull().default(false),
    /** `'pending'` or `'verified'`; null for an account never asked to confirm its address. */
    emailVerification: text('email_verification'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (t) => ({
    emailUnique: uniqueIndex('customers_email_unique').on(t.email),
  }),
)

// --- Refresh tokens --------------------------------------------------------

export const refreshTokens = pgTable(
  'refresh_tokens',
  {
    id: text('id').primaryKey(),
    customerId: text('customer_id').notNull(),
    tokenHash: text('token_hash').notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    replacedByJti: text('replaced_by_jti'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    // The sign-in a row descends from; null on a row written before sessions, read as a session of its own.
    sessionId: text('session_id'),
    sessionStartedAt: timestamp('session_started_at', { withTimezone: true }),
    device: text('device'),
  },
  (t) => ({
    customerIdx: index('refresh_tokens_customer_idx').on(t.customerId),
  }),
)

/** A password reset link's token: only its SHA-256 is kept, so the mail alone opens it. */
export const passwordResetTokens = pgTable(
  'password_reset_tokens',
  {
    id: text('id').primaryKey(),
    customerId: text('customer_id').notNull(),
    tokenHash: text('token_hash').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (t) => ({
    tokenHashIdx: uniqueIndex('password_reset_tokens_token_hash_idx').on(t.tokenHash),
    customerIdx: index('password_reset_tokens_customer_idx').on(t.customerId),
  }),
)

/** A sign-up confirmation link's token: only its SHA-256 is kept, so the mail alone opens it. */
export const emailVerificationTokens = pgTable(
  'email_verification_tokens',
  {
    id: text('id').primaryKey(),
    customerId: text('customer_id').notNull(),
    tokenHash: text('token_hash').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (t) => ({
    tokenHashIdx: uniqueIndex('email_verification_tokens_token_hash_idx').on(t.tokenHash),
    customerIdx: index('email_verification_tokens_customer_idx').on(t.customerId),
  }),
)

// --- Orders ----------------------------------------------------------------

/**
 * Text compared byte by byte under any database locale, so the dashboard's `'agent:' <= source < 'agent;'` range holds
 * every `agent:` value and nothing else (ICU collations put `;` before `:`).
 */
const byteOrderedText = customType<{ data: string }>({ dataType: () => 'text COLLATE "C"' })

export const orders = pgTable(
  'orders',
  {
    id: text('id').primaryKey(),
    orderNumber: text('order_number').notNull(),
    sequence: integer('sequence').notNull(),
    customerId: text('customer_id'),
    status: text('status', {
      enum: ['pending', 'confirmed', 'processing', 'shipped', 'delivered', 'cancelled'],
    })
      .notNull()
      .default('pending'),
    email: text('email').notNull(),
    billingAddress: jsonb('billing_address').notNull(),
    shippingAddress: jsonb('shipping_address').notNull(),
    lineItems: jsonb('line_items').notNull(),
    subtotalMinor: integer('subtotal_minor').notNull(),
    taxTotalMinor: integer('tax_total_minor').notNull().default(0),
    shippingTotalMinor: integer('shipping_total_minor').notNull().default(0),
    discountTotalMinor: integer('discount_total_minor').notNull().default(0),
    totalMinor: integer('total_minor').notNull(),
    currency: text('currency').notNull(),
    notes: text('notes').notNull().default(''),
    /** Staff and system notes, a list of `{ body, actor, at }`; `notes` is the shopper's own text. */
    staffNotes: jsonb('staff_notes').notNull().default([]),
    metadata: jsonb('metadata').notNull().default({}),
    paymentIntentId: text('payment_intent_id'),
    /** The cart the order was placed from; null for imported orders. */
    cartToken: text('cart_token'),
    capturedMinor: integer('captured_minor').notNull().default(0),
    capturedAt: timestamp('captured_at', { withTimezone: true }),
    /** Σ of the succeeded `order_refunds`, written in the transaction that settles each. */
    refundedMinor: integer('refunded_minor').notNull().default(0),
    captureMethod: text('capture_method', { enum: ['provider', 'manual', 'import'] }),
    /** `storefront`, `import` or `agent:<name>`: who brought the order. */
    source: byteOrderedText('source').notNull().default('storefront'),
    /** The order's line prices hold its tax: `tax_total_minor` is part of `total_minor`, not added to it. */
    pricesIncludeTax: boolean('prices_include_tax').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (t) => ({
    numberUnique: uniqueIndex('orders_number_unique').on(t.orderNumber),
    sequenceUnique: uniqueIndex('orders_sequence_unique').on(t.sequence),
    customerIdx: index('orders_customer_idx').on(t.customerId),
    statusIdx: index('orders_status_idx').on(t.status),
    paymentIntentIdx: index('orders_payment_intent_idx').on(t.paymentIntentId),
    // The dashboard's agent orders: a range on source, then the window on created_at.
    sourceCreatedIdx: index('orders_source_created_idx').on(t.source, t.createdAt),
    // One pending order per cart, whatever the checkout's lock does.
    pendingCartUnique: uniqueIndex('orders_pending_cart_unique')
      .on(t.cartToken)
      .where(sql`status = 'pending'`),
  }),
)

export const orderHistory = pgTable(
  'order_history',
  {
    id: text('id').primaryKey(),
    orderId: text('order_id').notNull(),
    fromStatus: text('from_status'),
    toStatus: text('to_status').notNull(),
    actor: text('actor').notNull(),
    note: text('note').notNull().default(''),
    timestamp: timestamp('timestamp', { withTimezone: true }).notNull(),
  },
  (t) => ({
    orderIdx: index('order_history_order_idx').on(t.orderId),
  }),
)

export const orderRefunds = pgTable(
  'order_refunds',
  {
    id: text('id').primaryKey(),
    orderId: text('order_id').notNull(),
    amountMinor: integer('amount_minor').notNull(),
    currency: text('currency').notNull(),
    providerRefundId: text('provider_refund_id'),
    status: text('status', { enum: ['pending', 'succeeded', 'failed'] })
      .notNull()
      .default('pending'),
    reason: text('reason'),
    actor: text('actor').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    /** The client's key for one refund request: a repeat of it on the order answers the refund it made. */
    requestId: text('request_id'),
    /** The order line the refund is for, by its variant, with that line's product; null when it names none. */
    variantId: text('variant_id'),
    productId: text('product_id'),
  },
  (t) => ({
    orderIdx: index('order_refunds_order_idx').on(t.orderId),
    requestIdx: uniqueIndex('order_refunds_order_request_idx').on(t.orderId, t.requestId),
  }),
)

/** What an order owes the tax provider that quoted it: its filed document and the refunds filed against it. */
export const orderTaxDocuments = pgTable(
  'order_tax_documents',
  {
    orderId: text('order_id').primaryKey(),
    provider: text('provider').notNull(),
    status: text('status', { enum: ['pending', 'committed'] })
      .notNull()
      .default('pending'),
    documentId: text('document_id'),
    committedAt: timestamp('committed_at', { withTimezone: true }),
    refundedMinor: integer('refunded_minor').notNull().default(0),
    /** The `order_refunds.id`s filed, in filing order. */
    filedRefundIds: jsonb('filed_refund_ids').$type<string[]>().notNull().default([]),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    /** Since when the record has owed the provider a commit or a refund; null when nothing is owed. */
    dueSince: timestamp('due_since', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (t) => ({
    dueIdx: index('order_tax_documents_due_since_idx').on(t.dueSince),
  }),
)

export const orderSequences = pgTable('order_sequences', {
  id: integer('id').primaryKey(),
  nextValue: integer('next_value').notNull(),
})

// The keys that open an order to a shopper with no session: the sha256 hex of each, never the key.
export const orderAccessKeys = pgTable(
  'order_access_keys',
  {
    id: text('id').primaryKey(),
    orderId: text('order_id').notNull(),
    keyHash: text('key_hash').notNull(),
    purpose: text('purpose', { enum: ['checkout', 'email'] }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => ({
    keyHashIdx: uniqueIndex('order_access_keys_key_hash_idx').on(t.keyHash),
    orderIdx: index('order_access_keys_order_idx').on(t.orderId),
  }),
)

// --- Inventory -------------------------------------------------------------

export const inventoryReservations = pgTable(
  'inventory_reservations',
  {
    reservationId: text('reservation_id').primaryKey(),
    variantId: text('variant_id').notNull(),
    qty: integer('qty').notNull(),
    orderRef: text('order_ref'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (t) => ({
    variantIdx: index('inv_reservations_variant_idx').on(t.variantId),
    expiresIdx: index('inv_reservations_expires_idx').on(t.expiresAt),
  }),
)

export const stockAdjustments = pgTable(
  'stock_adjustments',
  {
    id: text('id').primaryKey(),
    variantId: text('variant_id').notNull(),
    adjustment: integer('adjustment').notNull(),
    reason: text('reason', {
      enum: ['sale', 'return', 'manual', 'import', 'reservation-commit', 'reservation-release'],
    }).notNull(),
    actor: text('actor').notNull(),
    previousQty: integer('previous_qty').notNull(),
    newQty: integer('new_qty').notNull(),
    timestamp: timestamp('timestamp', { withTimezone: true }).notNull(),
  },
  (t) => ({
    variantIdx: index('stock_adjustments_variant_idx').on(t.variantId),
  }),
)

// --- Reviews ---------------------------------------------------------------

export const reviews = pgTable(
  'reviews',
  {
    id: text('id').primaryKey(),
    productId: text('product_id').notNull(),
    customerId: text('customer_id'),
    orderId: text('order_id'),
    rating: integer('rating').notNull(),
    title: text('title').notNull().default(''),
    body: text('body').notNull().default(''),
    moderationStatus: text('moderation_status', {
      enum: ['pending', 'approved', 'rejected'],
    })
      .notNull()
      .default('pending'),
    submittedAt: timestamp('submitted_at', { withTimezone: true }).notNull(),
    moderatedAt: timestamp('moderated_at', { withTimezone: true }),
    moderatedBy: text('moderated_by'),
  },
  (t) => ({
    productIdx: index('reviews_product_idx').on(t.productId),
    statusIdx: index('reviews_status_idx').on(t.moderationStatus),
    pairUnique: uniqueIndex('reviews_product_customer_unique')
      .on(t.productId, t.customerId)
      .where(sql`${t.customerId} IS NOT NULL`),
  }),
)

// --- Carts -----------------------------------------------------------------

export const carts = pgTable(
  'carts',
  {
    token: text('token').primaryKey(),
    customerId: text('customer_id'),
    currency: text('currency').notNull(),
    items: jsonb('items').notNull().default([]),
    lineCount: integer('line_count').notNull().default(0),
    subtotalMinor: integer('subtotal_minor').notNull().default(0),
    /** `storefront` or `agent:<name>`: who opened the cart. */
    source: text('source').notNull().default('storefront'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
    /** Set by the abandonment sweeper's claim; every cart write clears it, starting a new inactivity period. */
    abandonedNotifiedAt: timestamp('abandoned_notified_at', { withTimezone: true }),
    /** What the promotions engine last said; null while the cart holds no code. */
    promotions: jsonb('promotions'),
  },
  (t) => ({
    expiresIdx: index('carts_expires_idx').on(t.expiresAt),
    updatedIdx: index('carts_updated_idx').on(t.updatedAt),
    // The sign-in's lookup of a customer's cart; guest carts, most of the table, carry no customer.
    customerIdx: index('carts_customer_idx')
      .on(t.customerId)
      .where(sql`${t.customerId} IS NOT NULL`),
  }),
)

// --- Event log (outbox) and handler idempotency ----------------------------

export const events = pgTable(
  'events',
  {
    seq: bigserial('seq', { mode: 'number' }).primaryKey(),
    id: text('id').notNull(),
    type: text('type').notNull(),
    envelope: jsonb('envelope').notNull(),
    correlationId: text('correlation_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    /** Whose event it is (`subjectOf`): what a record's history reads by. */
    subjectType: text('subject_type'),
    subjectId: text('subject_id'),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
    attempts: integer('attempts').notNull().default(0),
    deadAt: timestamp('dead_at', { withTimezone: true }),
    /** A failed event is not handed to the bus again before this. */
    retryAt: timestamp('retry_at', { withTimezone: true }),
    /** The command whose `applied` audit entry has this id appended the event; null outside any command. */
    commandId: text('command_id'),
  },
  (t) => ({
    idUnique: uniqueIndex('events_id_unique').on(t.id),
    undeliveredIdx: index('events_undelivered_idx').on(t.deliveredAt, t.seq),
    correlationIdx: index('events_correlation_idx').on(t.correlationId, t.seq),
    catchUpIdx: index('events_catch_up_idx').on(t.deadAt, t.deliveredAt, t.seq),
    subjectIdx: index('events_subject_idx').on(t.subjectType, t.subjectId, t.seq),
  }),
)

export const processedEvents = pgTable(
  'processed_events',
  {
    handlerName: text('handler_name').notNull(),
    eventId: text('event_id').notNull(),
    processedAt: timestamp('processed_at', { withTimezone: true }).notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.handlerName, t.eventId] }),
  }),
)

// --- Settings --------------------------------------------------------------

const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => 'bytea',
})

/**
 * Values a store owner entered in the admin for the fields a provider package declares: a secret as AES-256-GCM
 * ciphertext with its IV, tag and key id, anything else as `plain`.
 */
export const settings = pgTable(
  'settings',
  {
    slot: text('slot').notNull(),
    path: text('path').notNull(),
    ciphertext: bytea('ciphertext'),
    plain: text('plain'),
    iv: bytea('iv'),
    tag: bytea('tag'),
    keyId: text('key_id'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
    updatedBy: text('updated_by'),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.slot, t.path] }),
    oneValue: check(
      'settings_one_value',
      sql`(${t.ciphertext} IS NULL) <> (${t.plain} IS NULL) AND (${t.ciphertext} IS NULL OR (${t.iv} IS NOT NULL AND ${t.tag} IS NOT NULL AND ${t.keyId} IS NOT NULL))`,
    ),
  }),
)

// --- Audit entries ---------------------------------------------------------

/**
 * One row per outermost command, appended in the command's transaction and never updated, deleted or pruned. A key
 * applies once per actor and command: only `applied` rows hold the partial unique index, so `replayed` and `refused`
 * rows may repeat one.
 */
export const auditEntries = pgTable(
  'audit_entries',
  {
    id: text('id').primaryKey(),
    at: timestamp('at', { withTimezone: true }).notNull(),
    actorKind: text('actor_kind').notNull(),
    actorId: text('actor_id').notNull(),
    command: text('command').notNull(),
    subjects: jsonb('subjects').notNull(),
    correlationId: text('correlation_id'),
    idempotencyKey: text('idempotency_key'),
    requestHash: text('request_hash'),
    outcome: text('outcome').notNull(),
    responseStatus: integer('response_status'),
    responseBody: jsonb('response_body'),
  },
  (t) => ({
    appliedKeyUnique: uniqueIndex('audit_entries_applied_key_unique')
      .on(t.actorId, t.command, t.idempotencyKey)
      .where(sql`${t.outcome} = 'applied' AND ${t.idempotencyKey} IS NOT NULL`),
    atIdx: index('audit_entries_at_idx').on(t.at, t.id),
    correlationIdx: index('audit_entries_correlation_idx').on(t.correlationId),
    outcomeCheck: check(
      'audit_entries_outcome',
      sql`${t.outcome} IN ('applied', 'refused', 'replayed')`,
    ),
  }),
)

// --- Alert subscriptions ---------------------------------------------------

/**
 * One row per address, variant and kind. The confirm token is reissued on each resubscribe; the unsubscribe token is
 * minted with the row and never changes, so the link in every email ever sent for it keeps working.
 */
export const alertSubscriptions = pgTable(
  'alert_subscriptions',
  {
    id: text('id').primaryKey(),
    email: text('email').notNull(),
    kind: text('kind').notNull(),
    variantId: text('variant_id').notNull(),
    productId: text('product_id').notNull(),
    status: text('status').notNull(),
    confirmToken: text('confirm_token').notNull(),
    unsubscribeToken: text('unsubscribe_token').notNull(),
    origin: text('origin').notNull(),
    baselinePriceMinor: integer('baseline_price_minor'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
    confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
    /** When its last confirmation was sent; a repeat subscribe within the interval sends none. */
    confirmationSentAt: timestamp('confirmation_sent_at', { withTimezone: true }),
  },
  (t) => ({
    addressUnique: uniqueIndex('alert_subscriptions_address_unique').on(
      t.email,
      t.variantId,
      t.kind,
    ),
    confirmTokenUnique: uniqueIndex('alert_subscriptions_confirm_token_unique').on(t.confirmToken),
    unsubscribeTokenUnique: uniqueIndex('alert_subscriptions_unsubscribe_token_unique').on(
      t.unsubscribeToken,
    ),
    fanOutIdx: index('alert_subscriptions_fan_out_idx').on(t.variantId, t.kind, t.status),
    kindCheck: check('alert_subscriptions_kind', sql`${t.kind} IN ('back_in_stock', 'price_drop')`),
    statusCheck: check(
      'alert_subscriptions_status',
      sql`${t.status} IN ('pending', 'active', 'fired', 'unsubscribed')`,
    ),
  }),
)

// --- Newsletter subscriptions ----------------------------------------------

/**
 * One row per normalised address. The confirm token is reissued when an address that left asks again; the unsubscribe
 * token is minted with the row and never changes, so the link in every mail ever sent for it keeps working.
 */
export const newsletterSubscriptions = pgTable(
  'newsletter_subscriptions',
  {
    id: text('id').primaryKey(),
    email: text('email').notNull(),
    status: text('status').notNull(),
    confirmToken: text('confirm_token').notNull(),
    unsubscribeToken: text('unsubscribe_token').notNull(),
    origin: text('origin').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
    confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
    /** When its last confirmation was asked for, beside its request event; a repeat within the interval sends none. */
    confirmationSentAt: timestamp('confirmation_sent_at', { withTimezone: true }).notNull(),
  },
  (t) => ({
    emailUnique: uniqueIndex('newsletter_subscriptions_email_unique').on(t.email),
    confirmTokenUnique: uniqueIndex('newsletter_subscriptions_confirm_token_unique').on(
      t.confirmToken,
    ),
    unsubscribeTokenUnique: uniqueIndex('newsletter_subscriptions_unsubscribe_token_unique').on(
      t.unsubscribeToken,
    ),
    statusCheck: check(
      'newsletter_subscriptions_status',
      sql`${t.status} IN ('pending', 'active', 'unsubscribed')`,
    ),
  }),
)

// --- Email suppressions ----------------------------------------------------

/**
 * One row per normalised address that hard-bounced or complained, which is sent no more alert mail. The first reason
 * stays; `event_id` is the feedback event that suppressed it.
 */
export const emailSuppressions = pgTable(
  'email_suppressions',
  {
    email: text('email').primaryKey(),
    reason: text('reason').notNull(),
    eventId: text('event_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (t) => ({
    reasonCheck: check(
      'email_suppressions_reason',
      sql`${t.reason} IN ('hard_bounce', 'complaint')`,
    ),
  }),
)

// --- Order shipments -------------------------------------------------------

/**
 * The parcel each shipped order went out in, written by the ship action: how a carrier's tracking update finds its
 * orders. `tracking_number` is normalised; one parcel may carry two orders, so it is not unique.
 */
export const orderShipments = pgTable(
  'order_shipments',
  {
    orderId: text('order_id')
      .primaryKey()
      .references(() => orders.id),
    carrier: text('carrier').notNull(),
    trackingNumber: text('tracking_number').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (t) => ({
    trackingNumberIdx: index('order_shipments_tracking_number_idx').on(t.trackingNumber),
  }),
)

// --- Proposals: agent writes a person or a policy decides ------------------

export const proposals = pgTable(
  'proposals',
  {
    id: text('id').primaryKey(),
    tool: text('tool').notNull(),
    command: text('command').notNull(),
    args: jsonb('args').notNull(),
    handles: jsonb('handles'),
    idempotencyKey: text('idempotency_key'),
    proposerId: text('proposer_id'),
    agentName: text('agent_name').notNull(),
    agentVersion: text('agent_version'),
    correlationId: text('correlation_id').notNull(),
    status: text('status').notNull(),
    decidedByKind: text('decided_by_kind'),
    decidedBy: text('decided_by'),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    reason: text('reason'),
    outcomeStatus: integer('outcome_status'),
    outcomeCode: text('outcome_code'),
    outcomeMessage: text('outcome_message'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    settledAt: timestamp('settled_at', { withTimezone: true }),
  },
  (t) => ({
    keyUnique: uniqueIndex('proposals_key_unique')
      .on(t.proposerId, t.tool, t.idempotencyKey)
      .where(sql`${t.proposerId} IS NOT NULL AND ${t.idempotencyKey} IS NOT NULL`),
    createdIdx: index('proposals_created_idx').on(t.createdAt, t.id),
    statusIdx: index('proposals_status_idx').on(t.status, t.createdAt, t.id),
    statusCheck: check(
      'proposals_status',
      sql`${t.status} IN ('pending', 'approved', 'rejected', 'applied', 'failed')`,
    ),
  }),
)

// --- Promotions --------------------------------------------------------------

export const promotions = pgTable(
  'promotions',
  {
    id: text('id').primaryKey(),
    code: text('code').notNull(),
    kind: text('kind').notNull(),
    percentBps: integer('percent_bps'),
    amountOffMinor: integer('amount_off_minor'),
    currency: text('currency'),
    minimumSubtotalMinor: integer('minimum_subtotal_minor'),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    usageCap: integer('usage_cap'),
    active: boolean('active').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (t) => ({
    codeLowerUnique: uniqueIndex('promotions_code_lower_unique').on(sql`lower(${t.code})`),
    createdIdx: index('promotions_created_idx').on(t.createdAt),
  }),
)

export const promotionRedemptions = pgTable(
  'promotion_redemptions',
  {
    promotionId: text('promotion_id').notNull(),
    // No foreign key to orders: the row is written before its order exists, in the same transaction.
    orderId: text('order_id').notNull(),
    sessionId: text('session_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.promotionId, t.orderId] }),
  }),
)

// --- Report rollups ---------------------------------------------------------

export const reportSalesHours = pgTable(
  'report_sales_hours',
  {
    hourStart: timestamp('hour_start', { withTimezone: true }).notNull(),
    localDay: text('local_day').notNull(),
    timezone: text('timezone').notNull(),
    currency: text('currency').notNull(),
    source: text('source').notNull(),
    capturedMinor: bigint('captured_minor', { mode: 'number' }).notNull().default(0),
    refundedMinor: bigint('refunded_minor', { mode: 'number' }).notNull().default(0),
    paidOrders: bigint('paid_orders', { mode: 'number' }).notNull().default(0),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.hourStart, t.currency, t.source] }),
    localDayIdx: index('report_sales_hours_local_day_idx').on(t.localDay),
  }),
)

export const reportFunnelDays = pgTable(
  'report_funnel_days',
  {
    localDay: text('local_day').notNull(),
    source: text('source').notNull(),
    timezone: text('timezone').notNull(),
    viewers: bigint('viewers', { mode: 'number' }).notNull().default(0),
    cartsWithItems: bigint('carts_with_items', { mode: 'number' }).notNull().default(0),
    checkoutsStarted: bigint('checkouts_started', { mode: 'number' }).notNull().default(0),
    paymentsFailed: bigint('payments_failed', { mode: 'number' }).notNull().default(0),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.localDay, t.source] }),
  }),
)

export const reportProductDays = pgTable(
  'report_product_days',
  {
    localDay: text('local_day').notNull(),
    variantId: text('variant_id').notNull(),
    currency: text('currency').notNull(),
    source: text('source').notNull(),
    timezone: text('timezone').notNull(),
    productId: text('product_id').notNull(),
    productName: text('product_name').notNull(),
    variantName: text('variant_name').notNull(),
    sku: text('sku').notNull(),
    units: bigint('units', { mode: 'number' }).notNull().default(0),
    lineSubtotalMinor: bigint('line_subtotal_minor', { mode: 'number' }).notNull().default(0),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.localDay, t.variantId, t.currency, t.source] }),
  }),
)

export const reportSearchDays = pgTable(
  'report_search_days',
  {
    localDay: text('local_day').notNull(),
    term: text('term').notNull(),
    timezone: text('timezone').notNull(),
    searches: bigint('searches', { mode: 'number' }).notNull().default(0),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.localDay, t.term] }),
  }),
)

export const reportMembers = pgTable(
  'report_members',
  {
    kind: text('kind').notNull(),
    localDay: text('local_day').notNull(),
    member: text('member').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.kind, t.localDay, t.member] }),
  }),
)

// --- Night shift ------------------------------------------------------------

export const insights = pgTable(
  'insights',
  {
    id: text('id').primaryKey(),
    job: text('job').notNull(),
    subject: text('subject').notNull(),
    runDay: text('run_day').notNull(),
    dataDay: text('data_day').notNull(),
    status: text('status').notNull(),
    severity: text('severity').notNull(),
    summary: text('summary').notNull(),
    facts: jsonb('facts').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    dismissedAt: timestamp('dismissed_at', { withTimezone: true }),
    guidance: text('guidance'),
    guidanceStatus: text('guidance_status'),
  },
  (t) => ({
    keyUnique: uniqueIndex('insights_key_unique').on(t.job, t.subject, t.runDay),
    subjectIdx: index('insights_subject_idx').on(t.job, t.subject, t.status),
    statusCheck: check('insights_status', sql`${t.status} IN ('open', 'dismissed')`),
  }),
)

export const nightShiftRuns = pgTable(
  'night_shift_runs',
  {
    job: text('job').notNull(),
    runDay: text('run_day').notNull(),
    status: text('status').notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    insights: integer('insights').notNull().default(0),
    error: text('error'),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.job, t.runDay] }),
    statusCheck: check(
      'night_shift_runs_status',
      sql`${t.status} IN ('running', 'done', 'failed')`,
    ),
  }),
)

// --- Notifications and the heartbeat ----------------------------------------

// What the notifier told the merchant, or is still telling: one row per notification, kept across its attempts.
export const notifications = pgTable(
  'notifications',
  {
    id: text('id').primaryKey(),
    key: text('key').notNull(),
    state: text('state').notNull(),
    severity: text('severity').notNull(),
    title: text('title').notNull(),
    summary: text('summary').notNull(),
    source: text('source').notNull(),
    data: jsonb('data').notNull().default({}),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    status: text('status').notNull(),
    /** Each channel to `pending`, `delivered` or `refused`. */
    channels: jsonb('channels').notNull().default({}),
    attempts: integer('attempts').notNull().default(0),
    /** When a pending row may next be claimed: its retry, or the end of the current claim's lease. */
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
    /** When a channel first took it. */
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
    failedAt: timestamp('failed_at', { withTimezone: true }),
    lastError: text('last_error'),
  },
  (t) => ({
    keyIdx: index('notifications_key_created_idx').on(t.key, t.createdAt),
    dueIdx: index('notifications_status_due_idx').on(t.status, t.nextAttemptAt),
  }),
)

// What each check of a `nymbal heartbeat` run found. `check` is reserved in SQL, hence `check_name`.
export const heartbeatRuns = pgTable(
  'heartbeat_runs',
  {
    id: text('id').primaryKey(),
    checkName: text('check_name').notNull(),
    status: text('status').notNull(),
    step: text('step'),
    detail: text('detail').notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
    durationMs: integer('duration_ms').notNull(),
    orderNumber: text('order_number'),
    paymentId: text('payment_id'),
    refund: text('refund'),
    /** Order numbers, or null. */
    unsettled: jsonb('unsettled'),
  },
  (t) => ({
    checkIdx: index('heartbeat_runs_check_started_idx').on(t.checkName, t.startedAt),
  }),
)

export const schema = {
  categories,
  products,
  variants,
  productCategories,
  customers,
  refreshTokens,
  passwordResetTokens,
  emailVerificationTokens,
  orders,
  orderHistory,
  orderSequences,
  orderAccessKeys,
  inventoryReservations,
  stockAdjustments,
  reviews,
  carts,
  events,
  processedEvents,
  settings,
  auditEntries,
  alertSubscriptions,
  newsletterSubscriptions,
  emailSuppressions,
  orderShipments,
  proposals,
  promotions,
  promotionRedemptions,
  reportSalesHours,
  reportFunnelDays,
  reportProductDays,
  reportSearchDays,
  reportMembers,
  insights,
  nightShiftRuns,
  notifications,
  heartbeatRuns,
}
