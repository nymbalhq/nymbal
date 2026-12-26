import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  lt,
  lte,
  ne,
  notInArray,
  or,
  sql,
  type SQL,
} from 'drizzle-orm'
import type {
  Address,
  CaptureMethod,
  Order,
  OrderLineItem,
  OrderSource,
  OrderStatus,
  PaymentState,
} from '@nymbalhq/types'
import { paymentState } from '@nymbalhq/types'
import {
  postgresDb,
  sqliteDb,
  type CommandStore,
  type ReadTx,
  type StoreRepository,
  type Tx,
} from '../db/command-store.js'
import * as sqliteSchema from '../db/schema/sqlite.js'
import * as postgresSchema from '../db/schema/postgres.js'
import type { NoteEntry } from '../order-notes.js'
import type { KeysetPage } from './page.js'
import { parseJson, fromTimestamp } from './json.js'

export interface CustomerOrderTotals {
  orderCount: number
  /** Σ (captured − refunded): the money the store kept. */
  keptMinor: number
  /** Orders that captured any money. */
  capturedCount: number
  firstAt: string | null
  lastAt: string | null
}

/** One agent's orders in a window: how many, and Σ (captured − refunded). */
export interface AgentSourceTotals {
  source: `agent:${string}`
  count: number
  revenueMinor: number
}

/** Every agent order in a window, and the agents that brought the most money. */
export interface AgentTotals {
  count: number
  revenueMinor: number
  /** At most `top` sources: revenue descending, then count descending, then source ascending. */
  bySource: AgentSourceTotals[]
}

// Every `agent:<name>` and nothing else, as a range a (source, created_at) btree serves; ';' follows ':' in byte order.
const AGENT_FROM = 'agent:'
const AGENT_TO = 'agent;'

/** The admin order list's filters, each run in the query. */
export interface OrderListFilter {
  status?: OrderStatus
  /** Where the money stands, as `paymentState` reads the stored amounts. */
  payment?: PaymentState
  /**
   * ISO instants in any form the route admits (a date, seconds without milliseconds, an offset), compared as instants:
   * createdAt >= from, createdAt <= to.
   */
  from?: string
  to?: string
  /** The customerId or the email holds it, case-insensitive, every character literal (% and _ are not wildcards). */
  customer?: string
  /** The orderNumber or the email holds it, case-insensitive, every character literal. */
  q?: string
  /** `customer` and `q` match the email only when it equals the term, trimmed, case-insensitive. */
  wholeEmail?: boolean
  /** The orderNumber equals it, case-insensitive. */
  number?: string
  /**
   * The shipping postalCode, upper-cased without spaces (U+0020 only), starts with this upper-cased without spaces,
   * every character literal; a missing or empty shipping postalCode matches nothing.
   */
  postcode?: string
  /** The shipping country equals this, case-insensitive; a missing or empty shipping country matches nothing. */
  country?: string
  /** `synthetic`: only the heartbeat's orders. Absent: every order but those. */
  source?: 'synthetic'
}

type OrdersTable = typeof sqliteSchema.orders | typeof postgresSchema.orders

/** `paymentState` in SQL: the orders whose stored amounts read as `state`. */
function paymentCondition(t: OrdersTable, state: PaymentState): SQL {
  const captured = sql`${t.capturedMinor}`
  const refunded = sql`${t.refundedMinor}`
  switch (state) {
    case 'unpaid':
      return sql`${captured} <= 0`
    case 'paid':
      return sql`${captured} > 0 AND ${refunded} <= 0`
    case 'partially_refunded':
      return sql`${refunded} > 0 AND ${refunded} < ${captured}`
    case 'refunded':
      return sql`${captured} > 0 AND ${refunded} >= ${captured}`
  }
}

/** The `where` of an order list and of its count, on one dialect. */
function listWhere(
  kind: CommandStore['kind'],
  t: OrdersTable,
  f: OrderListFilter,
): SQL | undefined {
  const at = (bound: string) =>
    kind === 'sqlite' ? new Date(bound).toISOString() : new Date(bound)
  const text = (value: string) => sql`cast(${value} as text)`
  // SQLite's own lower() folds ASCII alone, so that side goes through the store connection's unicode_lower.
  const fold = (value: SQL) =>
    kind === 'sqlite' ? sql`unicode_lower(${value})` : sql`lower(${value})`
  // instr and strpos compare characters, so a % or _ in the needle matches only itself.
  const holds = (column: SQL, needle: string) =>
    kind === 'sqlite'
      ? sql`instr(${fold(column)}, ${fold(text(needle))}) > 0`
      : sql`strpos(${fold(column)}, ${fold(text(needle))}) > 0`
  const shipped = (key: 'postalCode' | 'country') =>
    kind === 'sqlite'
      ? sql`json_extract(${t.shippingAddress}, ${sql.raw(`'$.${key}'`)})`
      : sql`(${t.shippingAddress} ->> ${sql.raw(`'${key}'`)})`
  const email = sql`${t.email}`
  const matchesEmail = (term: string) =>
    f.wholeEmail === true ? sql`${fold(email)} = ${fold(text(term.trim()))}` : holds(email, term)
  const conditions: Array<SQL | undefined> = [
    f.status === undefined ? undefined : eq(t.status, f.status),
    f.payment === undefined ? undefined : paymentCondition(t, f.payment),
    f.from === undefined ? undefined : gte(t.createdAt, at(f.from)),
    f.to === undefined ? undefined : lte(t.createdAt, at(f.to)),
    f.customer === undefined
      ? undefined
      : or(holds(sql`coalesce(${t.customerId}, '')`, f.customer), matchesEmail(f.customer)),
    f.q === undefined ? undefined : or(holds(sql`${t.orderNumber}`, f.q), matchesEmail(f.q)),
    f.number === undefined
      ? undefined
      : sql`${fold(sql`${t.orderNumber}`)} = ${fold(text(f.number))}`,
    f.source === 'synthetic' ? eq(t.source, 'synthetic') : ne(t.source, 'synthetic'),
  ]
  if (f.postcode !== undefined) {
    const stored = shipped('postalCode')
    const want = sql`upper(${text(f.postcode.replaceAll(' ', ''))})`
    conditions.push(
      sql`${stored} <> ''`,
      sql`substr(upper(replace(${stored}, ' ', '')), 1, length(${want})) = ${want}`,
    )
  }
  if (f.country !== undefined) {
    const stored = shipped('country')
    conditions.push(sql`${stored} <> ''`, sql`upper(${stored}) = upper(${text(f.country)})`)
  }
  return and(...conditions)
}

export interface OrderInsert {
  id: string
  orderNumber: string
  sequence: number
  customerId: string | null
  status: OrderStatus
  email: string
  billingAddress: Address
  shippingAddress: Address
  lineItems: OrderLineItem[]
  subtotalMinor: number
  taxTotalMinor: number
  shippingTotalMinor: number
  discountTotalMinor: number
  totalMinor: number
  currency: string
  notes?: string
  metadata?: Record<string, unknown>
  paymentIntentId?: string | null
  /** The cart a checkout order was placed from. */
  cartToken?: string | null
  /** An imported order's money; a checkout order starts with nothing captured. */
  capture?: OrderCapture & { refundedMinor: number }
  /** Who brought the order; `storefront` when not given. */
  source?: OrderSource
  /** The line prices hold the tax; false when not given. */
  pricesIncludeTax?: boolean
  createdAt: Date
  updatedAt: Date
}

export interface OrderCapture {
  amountMinor: number
  method: CaptureMethod
  at: Date
}

function rowToOrder(store: CommandStore['kind'], row: Record<string, unknown>): Order {
  return {
    id: String(row.id),
    orderNumber: String(row.orderNumber),
    sequence: Number(row.sequence),
    customerId: (row.customerId as string | null) ?? null,
    status: row.status as OrderStatus,
    email: String(row.email),
    billingAddress: parseJson<Address>(store, row.billingAddress, {} as Address),
    shippingAddress: parseJson<Address>(store, row.shippingAddress, {} as Address),
    lineItems: parseJson<OrderLineItem[]>(store, row.lineItems, []),
    subtotalMinor: Number(row.subtotalMinor),
    taxTotalMinor: Number(row.taxTotalMinor ?? 0),
    shippingTotalMinor: Number(row.shippingTotalMinor ?? 0),
    discountTotalMinor: Number(row.discountTotalMinor ?? 0),
    totalMinor: Number(row.totalMinor),
    currency: String(row.currency),
    notes: String(row.notes ?? ''),
    metadata: parseJson<Record<string, unknown>>(store, row.metadata, {}),
    paymentIntentId: (row.paymentIntentId as string | null) ?? null,
    capturedMinor: Number(row.capturedMinor ?? 0),
    capturedAt: row.capturedAt == null ? null : fromTimestamp(row.capturedAt),
    refundedMinor: Number(row.refundedMinor ?? 0),
    captureMethod: (row.captureMethod as CaptureMethod | null) ?? null,
    source: String(row.source) as OrderSource,
    pricesIncludeTax: Boolean(row.pricesIncludeTax),
    createdAt: fromTimestamp(row.createdAt),
    updatedAt: fromTimestamp(row.updatedAt),
  }
}

export interface OrderRepository extends StoreRepository {
  findById(tx: ReadTx, id: string): Promise<Order | null>
  /** The order, read under its row lock until the transaction ends (Postgres `FOR UPDATE`; on SQLite the open
   *  `BEGIN IMMEDIATE` transaction already holds every write). */
  lock(tx: Tx, id: string): Promise<Order | null>
  findByOrderNumber(tx: ReadTx, orderNumber: string): Promise<Order | null>
  findByPaymentIntentId(tx: ReadTx, paymentIntentId: string): Promise<Order | null>
  /** The cart's pending order: at most one, by the partial unique index on `cart_token`. */
  findPendingByCartToken(tx: ReadTx, cartToken: string): Promise<Order | null>
  /** The newest order the cart became: neither pending nor cancelled. */
  findLastConvertedByCartToken(tx: ReadTx, cartToken: string): Promise<Order | null>
  listByCustomer(tx: ReadTx, customerId: string, limit?: number): Promise<Order[]>
  /**
   * The customer's newest order (by `createdAt`, then id) in one of `statuses` whose line items hold the product, or
   * null: their orders are read newest first a page at a time until one does.
   */
  newestHolding(
    tx: ReadTx,
    customerId: string,
    productId: string,
    statuses: readonly OrderStatus[],
  ): Promise<Order | null>
  /** Totals over every order the customer has, however many. */
  totalsByCustomer(tx: ReadTx, customerId: string): Promise<CustomerOrderTotals>
  /** The `agent:` orders created at or after `since`, any status, and the `top` agents among them. */
  agentTotals(tx: ReadTx, since: Date, top: number): Promise<AgentTotals>
  /** The orders the filter matches, createdAt descending, then sequence descending. */
  list(tx: ReadTx, opts?: OrderListFilter & { limit?: number; offset?: number }): Promise<Order[]>
  /** How many orders the filter matches. */
  count(tx: ReadTx, filter?: OrderListFilter): Promise<number>
  /** Rows by id after `page.after`: a walk over the table that a concurrent write cannot make skip a row. */
  listPage(tx: ReadTx, page: KeysetPage): Promise<Order[]>
  insert(tx: Tx, o: OrderInsert): Promise<void>
  setStatus(tx: Tx, id: string, status: OrderStatus, updatedAt: Date): Promise<void>
  /** Sets `status` only while the order is still `from`; false when it was not, so a concurrent writer got there
   *  first. */
  setStatusIf(
    tx: Tx,
    id: string,
    from: OrderStatus,
    status: OrderStatus,
    updatedAt: Date,
  ): Promise<boolean>
  setPaymentIntent(tx: Tx, id: string, paymentIntentId: string, updatedAt: Date): Promise<void>
  recordCapture(tx: Tx, id: string, capture: OrderCapture): Promise<void>
  setRefunded(tx: Tx, id: string, refundedMinor: number, updatedAt: Date): Promise<void>
  /** The staff and system notes on the order, in the order they were added; empty for an unknown id. */
  staffNotes(tx: ReadTx, id: string): Promise<NoteEntry[]>
  /** Appends one staff or system note in a single statement, so two notes added at once both land. */
  addStaffNote(tx: Tx, id: string, note: NoteEntry, updatedAt: Date): Promise<void>
  /** Deletes the order's row alone: the rows that reference it go first. */
  delete(tx: Tx, id: string): Promise<void>
  /** Ids of the orders created at or after `since`. */
  idsCreatedSince(tx: ReadTx, since: Date): Promise<string[]>
}

const HOLDING_PAGE = 50

/** One page of the customer's orders in `statuses`, newest first (ties by id descending), after `after`. */
async function customerOrdersPage(
  tx: ReadTx,
  customerId: string,
  statuses: readonly OrderStatus[],
  after: { createdAt: string; id: string } | undefined,
): Promise<Order[]> {
  if (tx.kind === 'sqlite') {
    const t = sqliteSchema.orders
    const key =
      after === undefined
        ? undefined
        : { at: new Date(after.createdAt).toISOString(), id: after.id }
    const rows = sqliteDb(tx)
      .select()
      .from(t)
      .where(
        and(
          eq(t.customerId, customerId),
          inArray(t.status, [...statuses]),
          key === undefined
            ? undefined
            : or(lt(t.createdAt, key.at), and(eq(t.createdAt, key.at), lt(t.id, key.id))),
        ),
      )
      .orderBy(desc(t.createdAt), desc(t.id))
      .limit(HOLDING_PAGE)
      .all()
    return rows.map((r) => rowToOrder('sqlite', r as Record<string, unknown>))
  }
  const t = postgresSchema.orders
  const key = after === undefined ? undefined : { at: new Date(after.createdAt), id: after.id }
  const rows = await postgresDb(tx)
    .select()
    .from(t)
    .where(
      and(
        eq(t.customerId, customerId),
        inArray(t.status, [...statuses]),
        key === undefined
          ? undefined
          : or(lt(t.createdAt, key.at), and(eq(t.createdAt, key.at), lt(t.id, key.id))),
      ),
    )
    .orderBy(desc(t.createdAt), desc(t.id))
    .limit(HOLDING_PAGE)
  return rows.map((r) => rowToOrder('postgres', r as Record<string, unknown>))
}

export function createOrderRepository(store: CommandStore): OrderRepository {
  return {
    store,
    async findById(tx, id) {
      if (tx.kind === 'sqlite') {
        const row = sqliteDb(tx)
          .select()
          .from(sqliteSchema.orders)
          .where(eq(sqliteSchema.orders.id, id))
          .get()
        return row ? rowToOrder('sqlite', row as Record<string, unknown>) : null
      }
      const [row] = await postgresDb(tx)
        .select()
        .from(postgresSchema.orders)
        .where(eq(postgresSchema.orders.id, id))
      return row ? rowToOrder('postgres', row as Record<string, unknown>) : null
    },
    async lock(tx, id) {
      if (tx.kind === 'sqlite') {
        const row = sqliteDb(tx)
          .select()
          .from(sqliteSchema.orders)
          .where(eq(sqliteSchema.orders.id, id))
          .get()
        return row ? rowToOrder('sqlite', row as Record<string, unknown>) : null
      }
      const [row] = await postgresDb(tx)
        .select()
        .from(postgresSchema.orders)
        .where(eq(postgresSchema.orders.id, id))
        .for('update')
      return row ? rowToOrder('postgres', row as Record<string, unknown>) : null
    },
    async findByOrderNumber(tx, orderNumber) {
      if (tx.kind === 'sqlite') {
        const row = sqliteDb(tx)
          .select()
          .from(sqliteSchema.orders)
          .where(eq(sqliteSchema.orders.orderNumber, orderNumber))
          .get()
        return row ? rowToOrder('sqlite', row as Record<string, unknown>) : null
      }
      const [row] = await postgresDb(tx)
        .select()
        .from(postgresSchema.orders)
        .where(eq(postgresSchema.orders.orderNumber, orderNumber))
      return row ? rowToOrder('postgres', row as Record<string, unknown>) : null
    },
    async findByPaymentIntentId(tx, paymentIntentId) {
      if (tx.kind === 'sqlite') {
        const row = sqliteDb(tx)
          .select()
          .from(sqliteSchema.orders)
          .where(eq(sqliteSchema.orders.paymentIntentId, paymentIntentId))
          .get()
        return row ? rowToOrder('sqlite', row as Record<string, unknown>) : null
      }
      const [row] = await postgresDb(tx)
        .select()
        .from(postgresSchema.orders)
        .where(eq(postgresSchema.orders.paymentIntentId, paymentIntentId))
        .limit(1)
      return row ? rowToOrder('postgres', row as Record<string, unknown>) : null
    },
    async findPendingByCartToken(tx, cartToken) {
      if (tx.kind === 'sqlite') {
        const o = sqliteSchema.orders
        const row = sqliteDb(tx)
          .select()
          .from(o)
          .where(and(eq(o.cartToken, cartToken), eq(o.status, 'pending')))
          .get()
        return row ? rowToOrder('sqlite', row as Record<string, unknown>) : null
      }
      const o = postgresSchema.orders
      const [row] = await postgresDb(tx)
        .select()
        .from(o)
        .where(and(eq(o.cartToken, cartToken), eq(o.status, 'pending')))
      return row ? rowToOrder('postgres', row as Record<string, unknown>) : null
    },
    async findLastConvertedByCartToken(tx, cartToken) {
      const unconverted = ['pending', 'cancelled'] as const
      if (tx.kind === 'sqlite') {
        const o = sqliteSchema.orders
        const row = sqliteDb(tx)
          .select()
          .from(o)
          .where(and(eq(o.cartToken, cartToken), notInArray(o.status, [...unconverted])))
          .orderBy(desc(o.sequence))
          .limit(1)
          .get()
        return row ? rowToOrder('sqlite', row as Record<string, unknown>) : null
      }
      const o = postgresSchema.orders
      const [row] = await postgresDb(tx)
        .select()
        .from(o)
        .where(and(eq(o.cartToken, cartToken), notInArray(o.status, [...unconverted])))
        .orderBy(desc(o.sequence))
        .limit(1)
      return row ? rowToOrder('postgres', row as Record<string, unknown>) : null
    },
    async listByCustomer(tx, customerId, limit = 50) {
      if (tx.kind === 'sqlite') {
        const rows = sqliteDb(tx)
          .select()
          .from(sqliteSchema.orders)
          .where(eq(sqliteSchema.orders.customerId, customerId))
          .orderBy(desc(sqliteSchema.orders.createdAt))
          .limit(limit)
          .all()
        return rows.map((r) => rowToOrder('sqlite', r as Record<string, unknown>))
      }
      const rows = await postgresDb(tx)
        .select()
        .from(postgresSchema.orders)
        .where(eq(postgresSchema.orders.customerId, customerId))
        .orderBy(desc(postgresSchema.orders.createdAt))
        .limit(limit)
      return rows.map((r) => rowToOrder('postgres', r as Record<string, unknown>))
    },
    async newestHolding(tx, customerId, productId, statuses) {
      if (statuses.length === 0) return null
      let after: { createdAt: string; id: string } | undefined
      for (;;) {
        const page = await customerOrdersPage(tx, customerId, statuses, after)
        const holding = page.find(
          (o) =>
            paymentState(o) !== 'refunded' &&
            o.lineItems.some((line) => line.productId === productId),
        )
        if (holding !== undefined) return holding
        const last = page[page.length - 1]
        if (page.length < HOLDING_PAGE || last === undefined) return null
        after = { createdAt: last.createdAt, id: last.id }
      }
    },
    async totalsByCustomer(tx, customerId) {
      const o = tx.kind === 'sqlite' ? sqliteSchema.orders : postgresSchema.orders
      const columns = {
        orderCount: sql<number | string>`count(*)`,
        keptMinor: sql<number | string | null>`sum(${o.capturedMinor} - ${o.refundedMinor})`,
        capturedCount: sql<
          number | string | null
        >`sum(case when ${o.capturedMinor} > 0 then 1 else 0 end)`,
        // Decoded as the column is: node-postgres under drizzle answers timestamps as raw text.
        firstAt: sql`min(${o.createdAt})`.mapWith(o.createdAt),
        lastAt: sql`max(${o.createdAt})`.mapWith(o.createdAt),
      }
      const row =
        tx.kind === 'sqlite'
          ? sqliteDb(tx)
              .select(columns)
              .from(sqliteSchema.orders)
              .where(eq(sqliteSchema.orders.customerId, customerId))
              .get()
          : (
              await postgresDb(tx)
                .select(columns)
                .from(postgresSchema.orders)
                .where(eq(postgresSchema.orders.customerId, customerId))
            )[0]
      return {
        orderCount: Number(row?.orderCount ?? 0),
        keptMinor: Number(row?.keptMinor ?? 0),
        capturedCount: Number(row?.capturedCount ?? 0),
        firstAt: row?.firstAt == null ? null : fromTimestamp(row.firstAt),
        lastAt: row?.lastAt == null ? null : fromTimestamp(row.lastAt),
      }
    },
    async agentTotals(tx, since, top) {
      const o = tx.kind === 'sqlite' ? sqliteSchema.orders : postgresSchema.orders
      const count = sql<number | string>`count(*)`
      const revenue = sql<number | string | null>`sum(${o.capturedMinor} - ${o.refundedMinor})`
      const window = and(
        gte(o.source, AGENT_FROM),
        lt(o.source, AGENT_TO),
        gte(o.createdAt, tx.kind === 'sqlite' ? since.toISOString() : since),
      )
      const order = [desc(revenue), desc(count), asc(o.source)]
      let totals: { count: number | string; revenue: number | string | null } | undefined
      let groups: Array<{ source: string; count: number | string; revenue: number | string | null }>
      if (tx.kind === 'sqlite') {
        const db = sqliteDb(tx)
        totals = db.select({ count, revenue }).from(sqliteSchema.orders).where(window).get()
        groups = db
          .select({ source: sqliteSchema.orders.source, count, revenue })
          .from(sqliteSchema.orders)
          .where(window)
          .groupBy(sqliteSchema.orders.source)
          .orderBy(...order)
          .limit(top)
          .all()
      } else {
        const db = postgresDb(tx)
        totals = (await db.select({ count, revenue }).from(postgresSchema.orders).where(window))[0]
        groups = await db
          .select({ source: postgresSchema.orders.source, count, revenue })
          .from(postgresSchema.orders)
          .where(window)
          .groupBy(postgresSchema.orders.source)
          .orderBy(...order)
          .limit(top)
      }
      return {
        count: Number(totals?.count ?? 0),
        revenueMinor: Number(totals?.revenue ?? 0),
        bySource: groups.map((g) => ({
          source: g.source as `agent:${string}`,
          count: Number(g.count),
          revenueMinor: Number(g.revenue ?? 0),
        })),
      }
    },
    async listPage(tx, page) {
      if (tx.kind === 'sqlite') {
        const t = sqliteSchema.orders
        const rows = sqliteDb(tx)
          .select()
          .from(t)
          .where(page.after === undefined ? undefined : gt(t.id, page.after))
          .orderBy(asc(t.id))
          .limit(page.limit)
          .all()
        return rows.map((r) => rowToOrder('sqlite', r as Record<string, unknown>))
      }
      const t = postgresSchema.orders
      const rows = await postgresDb(tx)
        .select()
        .from(t)
        .where(page.after === undefined ? undefined : gt(t.id, page.after))
        .orderBy(asc(t.id))
        .limit(page.limit)
      return rows.map((r) => rowToOrder('postgres', r as Record<string, unknown>))
    },
    async list(tx, opts = {}) {
      const { limit = 100, offset = 0, ...filter } = opts
      if (tx.kind === 'sqlite') {
        const t = sqliteSchema.orders
        const rows = sqliteDb(tx)
          .select()
          .from(t)
          .where(listWhere('sqlite', t, filter))
          .orderBy(desc(t.createdAt), desc(t.sequence))
          .limit(limit)
          .offset(offset)
          .all()
        return rows.map((r) => rowToOrder('sqlite', r as Record<string, unknown>))
      }
      const t = postgresSchema.orders
      const rows = await postgresDb(tx)
        .select()
        .from(t)
        .where(listWhere('postgres', t, filter))
        .orderBy(desc(t.createdAt), desc(t.sequence))
        .limit(limit)
        .offset(offset)
      return rows.map((r) => rowToOrder('postgres', r as Record<string, unknown>))
    },
    async count(tx, filter = {}) {
      const n = sql<number | string>`count(*)`
      if (tx.kind === 'sqlite') {
        const t = sqliteSchema.orders
        const row = sqliteDb(tx)
          .select({ n })
          .from(t)
          .where(listWhere('sqlite', t, filter))
          .get()
        return Number(row?.n ?? 0)
      }
      const t = postgresSchema.orders
      const [row] = await postgresDb(tx)
        .select({ n })
        .from(t)
        .where(listWhere('postgres', t, filter))
      return Number(row?.n ?? 0)
    },
    async insert(tx, o) {
      const common = {
        id: o.id,
        orderNumber: o.orderNumber,
        sequence: o.sequence,
        customerId: o.customerId,
        status: o.status,
        email: o.email,
        subtotalMinor: o.subtotalMinor,
        taxTotalMinor: o.taxTotalMinor,
        shippingTotalMinor: o.shippingTotalMinor,
        discountTotalMinor: o.discountTotalMinor,
        totalMinor: o.totalMinor,
        currency: o.currency,
        notes: o.notes ?? '',
        paymentIntentId: o.paymentIntentId ?? null,
        cartToken: o.cartToken ?? null,
        capturedMinor: o.capture?.amountMinor ?? 0,
        refundedMinor: o.capture?.refundedMinor ?? 0,
        captureMethod: o.capture?.method ?? null,
        source: o.source ?? 'storefront',
        pricesIncludeTax: o.pricesIncludeTax ?? false,
      }
      if (tx.kind === 'sqlite') {
        sqliteDb(tx)
          .insert(sqliteSchema.orders)
          .values({
            ...common,
            billingAddress: JSON.stringify(o.billingAddress),
            shippingAddress: JSON.stringify(o.shippingAddress),
            lineItems: JSON.stringify(o.lineItems),
            metadata: JSON.stringify(o.metadata ?? {}),
            capturedAt: o.capture?.at.toISOString() ?? null,
            createdAt: o.createdAt.toISOString(),
            updatedAt: o.updatedAt.toISOString(),
          })
          .run()
        return
      }
      await postgresDb(tx)
        .insert(postgresSchema.orders)
        .values({
          ...common,
          billingAddress: o.billingAddress,
          shippingAddress: o.shippingAddress,
          lineItems: o.lineItems,
          metadata: o.metadata ?? {},
          capturedAt: o.capture?.at ?? null,
          createdAt: o.createdAt,
          updatedAt: o.updatedAt,
        })
    },
    async setStatus(tx, id, status, updatedAt) {
      if (tx.kind === 'sqlite') {
        sqliteDb(tx)
          .update(sqliteSchema.orders)
          .set({ status, updatedAt: updatedAt.toISOString() })
          .where(eq(sqliteSchema.orders.id, id))
          .run()
        return
      }
      await postgresDb(tx)
        .update(postgresSchema.orders)
        .set({ status, updatedAt })
        .where(eq(postgresSchema.orders.id, id))
    },
    async setStatusIf(tx, id, from, status, updatedAt) {
      if (tx.kind === 'sqlite') {
        const o = sqliteSchema.orders
        const { changes } = sqliteDb(tx)
          .update(o)
          .set({ status, updatedAt: updatedAt.toISOString() })
          .where(and(eq(o.id, id), eq(o.status, from)))
          .run()
        return changes > 0
      }
      const o = postgresSchema.orders
      const result = await postgresDb(tx)
        .update(o)
        .set({ status, updatedAt })
        .where(and(eq(o.id, id), eq(o.status, from)))
      return (result.rowCount ?? 0) > 0
    },
    async setPaymentIntent(tx, id, paymentIntentId, updatedAt) {
      if (tx.kind === 'sqlite') {
        sqliteDb(tx)
          .update(sqliteSchema.orders)
          .set({ paymentIntentId, updatedAt: updatedAt.toISOString() })
          .where(eq(sqliteSchema.orders.id, id))
          .run()
        return
      }
      await postgresDb(tx)
        .update(postgresSchema.orders)
        .set({ paymentIntentId, updatedAt })
        .where(eq(postgresSchema.orders.id, id))
    },
    async recordCapture(tx, id, capture) {
      const values = {
        capturedMinor: capture.amountMinor,
        captureMethod: capture.method,
      }
      if (tx.kind === 'sqlite') {
        const at = capture.at.toISOString()
        sqliteDb(tx)
          .update(sqliteSchema.orders)
          .set({ ...values, capturedAt: at, updatedAt: at })
          .where(eq(sqliteSchema.orders.id, id))
          .run()
        return
      }
      await postgresDb(tx)
        .update(postgresSchema.orders)
        .set({ ...values, capturedAt: capture.at, updatedAt: capture.at })
        .where(eq(postgresSchema.orders.id, id))
    },
    async setRefunded(tx, id, refundedMinor, updatedAt) {
      if (tx.kind === 'sqlite') {
        sqliteDb(tx)
          .update(sqliteSchema.orders)
          .set({ refundedMinor, updatedAt: updatedAt.toISOString() })
          .where(eq(sqliteSchema.orders.id, id))
          .run()
        return
      }
      await postgresDb(tx)
        .update(postgresSchema.orders)
        .set({ refundedMinor, updatedAt })
        .where(eq(postgresSchema.orders.id, id))
    },
    async staffNotes(tx, id) {
      if (tx.kind === 'sqlite') {
        const row = sqliteDb(tx)
          .select({ staffNotes: sqliteSchema.orders.staffNotes })
          .from(sqliteSchema.orders)
          .where(eq(sqliteSchema.orders.id, id))
          .get()
        return parseJson<NoteEntry[]>('sqlite', row?.staffNotes, [])
      }
      const [row] = await postgresDb(tx)
        .select({ staffNotes: postgresSchema.orders.staffNotes })
        .from(postgresSchema.orders)
        .where(eq(postgresSchema.orders.id, id))
      return parseJson<NoteEntry[]>('postgres', row?.staffNotes, [])
    },
    async addStaffNote(tx, id, note, updatedAt) {
      const entry = JSON.stringify(note)
      if (tx.kind === 'sqlite') {
        const s = sqliteSchema.orders
        sqliteDb(tx)
          .update(s)
          .set({
            staffNotes: sql`json_insert(${s.staffNotes}, '$[#]', json(${entry}))`,
            updatedAt: updatedAt.toISOString(),
          })
          .where(eq(s.id, id))
          .run()
        return
      }
      const p = postgresSchema.orders
      await postgresDb(tx)
        .update(p)
        .set({ staffNotes: sql`${p.staffNotes} || jsonb_build_array(${entry}::jsonb)`, updatedAt })
        .where(eq(p.id, id))
    },
    async delete(tx, id) {
      if (tx.kind === 'sqlite') {
        sqliteDb(tx).delete(sqliteSchema.orders).where(eq(sqliteSchema.orders.id, id)).run()
        return
      }
      await postgresDb(tx).delete(postgresSchema.orders).where(eq(postgresSchema.orders.id, id))
    },
    async idsCreatedSince(tx, since) {
      if (tx.kind === 'sqlite') {
        const t = sqliteSchema.orders
        return sqliteDb(tx)
          .select({ id: t.id })
          .from(t)
          .where(gte(t.createdAt, since.toISOString()))
          .all()
          .map((r) => r.id)
      }
      const t = postgresSchema.orders
      const rows = await postgresDb(tx).select({ id: t.id }).from(t).where(gte(t.createdAt, since))
      return rows.map((r) => r.id)
    },
  }
}
