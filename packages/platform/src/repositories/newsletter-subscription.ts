import { and, desc, eq, inArray, notExists, sql } from 'drizzle-orm'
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

export type NewsletterStatus = 'pending' | 'active' | 'unsubscribed'

/** A row of `newsletter_subscriptions`: one address's place on the store's list. */
export interface NewsletterSubscription {
  id: string
  /** Trimmed and lower-cased. */
  email: string
  status: NewsletterStatus
  confirmToken: string
  unsubscribeToken: string
  /** The storefront origin its links point at. */
  origin: string
  createdAt: Date
  updatedAt: Date
  confirmedAt: Date | null
  confirmationSentAt: Date
}

/** A subscribe that is due a confirmation: a new row's values, of which a row already there takes what is due. */
export interface NewsletterSubscribeRequest {
  id: string
  email: string
  confirmToken: string
  unsubscribeToken: string
  origin: string
  at: Date
  /** A pending row whose last confirmation was asked for at or before this is due another. */
  dueBefore: Date
}

export interface NewsletterSubscriber {
  email: string
  confirmedAt: Date
}

export interface NewsletterSubscriptionRepository extends StoreRepository {
  /**
   * One write on the unique email, made only when a confirmation is due: a new row is `pending`; a `pending` row whose
   * last confirmation was asked for at or before `dueBefore` takes the request's origin and time and keeps its confirm
   * token; an `unsubscribed` row returns to `pending` with the request's origin, time and confirm token (its
   * unsubscribe token is kept). An `active` row, or a `pending` one asked for since, is not written. Answers the row
   * after the write, or null when nothing was written.
   */
  requestConfirmation(
    tx: Tx,
    request: NewsletterSubscribeRequest,
  ): Promise<NewsletterSubscription | null>
  findByConfirmToken(tx: ReadTx, token: string): Promise<NewsletterSubscription | null>
  findByUnsubscribeToken(tx: ReadTx, token: string): Promise<NewsletterSubscription | null>
  findById(tx: ReadTx, id: string): Promise<NewsletterSubscription | null>
  /** Moves the row to `status` when its status is one of `from`, `active` with its confirmed time: answers whether it moved. */
  move(
    tx: Tx,
    id: string,
    status: NewsletterStatus,
    from: readonly NewsletterStatus[],
    at: Date,
  ): Promise<boolean>
  /** Every `active` address that is not suppressed, the latest confirmed first. */
  listSubscribers(tx: ReadTx): Promise<NewsletterSubscriber[]>
}

type SqliteRow = typeof sqliteSchema.newsletterSubscriptions.$inferSelect
type PostgresRow = typeof postgresSchema.newsletterSubscriptions.$inferSelect

function fromSqlite(row: SqliteRow): NewsletterSubscription {
  return {
    ...row,
    status: row.status as NewsletterStatus,
    createdAt: new Date(row.createdAt),
    updatedAt: new Date(row.updatedAt),
    confirmedAt: row.confirmedAt === null ? null : new Date(row.confirmedAt),
    confirmationSentAt: new Date(row.confirmationSentAt),
  }
}

function fromPostgres(row: PostgresRow): NewsletterSubscription {
  return { ...row, status: row.status as NewsletterStatus }
}

export function createNewsletterSubscriptionRepository(
  store: CommandStore,
): NewsletterSubscriptionRepository {
  const s = sqliteSchema.newsletterSubscriptions
  const p = postgresSchema.newsletterSubscriptions
  const sSuppressed = sqliteSchema.emailSuppressions
  const pSuppressed = postgresSchema.emailSuppressions

  async function findOne(
    tx: ReadTx,
    where: (t: typeof s | typeof p) => ReturnType<typeof eq>,
  ): Promise<NewsletterSubscription | null> {
    if (tx.kind === 'sqlite') {
      const row = sqliteDb(tx).select().from(s).where(where(s)).get()
      return row === undefined ? null : fromSqlite(row)
    }
    const [row] = await postgresDb(tx).select().from(p).where(where(p)).limit(1)
    return row === undefined ? null : fromPostgres(row)
  }

  return {
    store,
    async requestConfirmation(tx, r) {
      const left = (t: typeof s | typeof p) => sql`${t.status} = 'unsubscribed'`
      const set = (t: typeof s | typeof p) => ({
        status: sql`'pending'`,
        origin: sql`excluded.origin`,
        confirmToken: sql`CASE WHEN ${left(t)} THEN excluded.confirm_token ELSE ${t.confirmToken} END`,
        confirmedAt: sql`NULL`,
        confirmationSentAt: sql`excluded.confirmation_sent_at`,
        updatedAt: sql`excluded.updated_at`,
      })
      const values = {
        id: r.id,
        email: r.email,
        status: 'pending' as const,
        confirmToken: r.confirmToken,
        unsubscribeToken: r.unsubscribeToken,
        origin: r.origin,
        confirmedAt: null,
      }
      if (tx.kind === 'sqlite') {
        const at = r.at.toISOString()
        const row = sqliteDb(tx)
          .insert(s)
          .values({ ...values, createdAt: at, updatedAt: at, confirmationSentAt: at })
          .onConflictDoUpdate({
            target: s.email,
            set: set(s),
            setWhere: sql`${left(s)} OR (${s.status} = 'pending' AND ${s.confirmationSentAt} <= ${r.dueBefore.toISOString()})`,
          })
          .returning()
          .get()
        return row === undefined ? null : fromSqlite(row)
      }
      const [row] = await postgresDb(tx)
        .insert(p)
        .values({ ...values, createdAt: r.at, updatedAt: r.at, confirmationSentAt: r.at })
        .onConflictDoUpdate({
          target: p.email,
          set: set(p),
          setWhere: sql`${left(p)} OR (${p.status} = 'pending' AND ${p.confirmationSentAt} <= ${r.dueBefore.toISOString()}::timestamptz)`,
        })
        .returning()
      return row === undefined ? null : fromPostgres(row)
    },
    findByConfirmToken: (tx, token) => findOne(tx, (t) => eq(t.confirmToken, token)),
    findByUnsubscribeToken: (tx, token) => findOne(tx, (t) => eq(t.unsubscribeToken, token)),
    findById: (tx, id) => findOne(tx, (t) => eq(t.id, id)),
    async move(tx, id, status, from, at) {
      const confirmed = status === 'active'
      if (tx.kind === 'sqlite') {
        const iso = at.toISOString()
        const result = sqliteDb(tx)
          .update(s)
          .set({ status, updatedAt: iso, ...(confirmed && { confirmedAt: iso }) })
          .where(and(eq(s.id, id), inArray(s.status, [...from])))
          .run()
        return result.changes > 0
      }
      const rows = await postgresDb(tx)
        .update(p)
        .set({ status, updatedAt: at, ...(confirmed && { confirmedAt: at }) })
        .where(and(eq(p.id, id), inArray(p.status, [...from])))
        .returning({ id: p.id })
      return rows.length > 0
    },
    async listSubscribers(tx) {
      if (tx.kind === 'sqlite') {
        return sqliteDb(tx)
          .select({ email: s.email, confirmedAt: s.confirmedAt })
          .from(s)
          .where(
            and(
              eq(s.status, 'active'),
              notExists(
                sqliteDb(tx)
                  .select({ one: sql`1` })
                  .from(sSuppressed)
                  .where(eq(sSuppressed.email, s.email)),
              ),
            ),
          )
          .orderBy(desc(s.confirmedAt))
          .all()
          .map((row) => ({ email: row.email, confirmedAt: new Date(row.confirmedAt!) }))
      }
      const rows = await postgresDb(tx)
        .select({ email: p.email, confirmedAt: p.confirmedAt })
        .from(p)
        .where(
          and(
            eq(p.status, 'active'),
            notExists(
              postgresDb(tx)
                .select({ one: sql`1` })
                .from(pSuppressed)
                .where(eq(pSuppressed.email, p.email)),
            ),
          ),
        )
        .orderBy(desc(p.confirmedAt))
      return rows.map((row) => ({ email: row.email, confirmedAt: row.confirmedAt! }))
    },
  }
}
