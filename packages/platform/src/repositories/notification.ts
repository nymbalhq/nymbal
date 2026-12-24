import { and, asc, desc, eq, gte, isNotNull, lte, or, sql } from 'drizzle-orm'
import type { Notification, NotificationSeverity, NotificationState } from '@nymbalhq/types'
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
import { fromTimestamp, parseJson, serialiseJson } from './json.js'

export type NotificationStatus = 'pending' | 'delivered' | 'failed' | 'superseded'
/** Where one channel stands with a notification. */
export type ChannelState = 'pending' | 'delivered' | 'refused'

export interface NotificationRecord {
  id: string
  key: string
  state: NotificationState
  severity: NotificationSeverity
  title: string
  summary: string
  source: string
  data: Notification['data']
  occurredAt: string
  createdAt: string
  status: NotificationStatus
  channels: Record<string, ChannelState>
  attempts: number
  nextAttemptAt: string | null
  deliveredAt: string | null
  failedAt: string | null
  lastError: string | null
}

/** What one attempt's result write sets. */
export interface AttemptOutcome {
  status: Exclude<NotificationStatus, 'superseded'>
  channels: Record<string, ChannelState>
  /** When a row left pending is due again; null once it is settled. */
  nextAttemptAt: Date | null
  lastError: string | null
  /** Some channel has taken the row: `delivered_at` is set unless it already was. */
  taken: boolean
  at: Date
}

export interface NotificationRepository extends StoreRepository {
  /** The key's newest row that counts (pending, or taken by some channel), by `created_at` then `id`. */
  current(tx: ReadTx, key: string): Promise<NotificationRecord | null>
  /** Settles every pending row of the key as `superseded`, unsent. */
  supersede(tx: Tx, key: string): Promise<number>
  insert(tx: Tx, row: NotificationRecord): Promise<void>
  find(tx: ReadTx, id: string): Promise<NotificationRecord | null>
  /** Pending rows whose `next_attempt_at` has come, the longest due first. */
  listDue(tx: ReadTx, now: Date, limit: number): Promise<NotificationRecord[]>
  /**
   * Takes attempt `attempts + 1` of a pending row that is due and still at `attempts`, holding it until `leaseUntil`;
   * the row as claimed, or null when another caller took it or it settled.
   */
  claim(
    tx: Tx,
    id: string,
    attempts: number,
    now: Date,
    leaseUntil: Date,
  ): Promise<NotificationRecord | null>
  /** The result of attempt `attempts`; false, and nothing written, when the row is no longer that pending attempt. */
  settle(tx: Tx, id: string, attempts: number, outcome: AttemptOutcome): Promise<boolean>
  /** Fails a due pending row at `attempts` without a send: its last attempt died with its process. */
  failUnsent(tx: Tx, id: string, attempts: number, now: Date): Promise<boolean>
  /** When each row that failed at or after `since` failed. */
  failedSince(tx: ReadTx, since: Date): Promise<string[]>
  /** The newest `limit` rows, by `created_at` then `id`, newest first. */
  listNewest(tx: ReadTx, limit: number): Promise<NotificationRecord[]>
}

function toRecord(kind: 'sqlite' | 'postgres', row: Record<string, unknown>): NotificationRecord {
  const at = (value: unknown) => (value == null ? null : fromTimestamp(value))
  return {
    id: String(row.id),
    key: String(row.key),
    state: row.state as NotificationState,
    severity: row.severity as NotificationSeverity,
    title: String(row.title),
    summary: String(row.summary),
    source: String(row.source),
    data: parseJson<Notification['data']>(kind, row.data, {}),
    occurredAt: fromTimestamp(row.occurredAt),
    createdAt: fromTimestamp(row.createdAt),
    status: row.status as NotificationStatus,
    channels: parseJson<Record<string, ChannelState>>(kind, row.channels, {}),
    attempts: Number(row.attempts),
    nextAttemptAt: at(row.nextAttemptAt),
    deliveredAt: at(row.deliveredAt),
    failedAt: at(row.failedAt),
    lastError: (row.lastError as string | null) ?? null,
  }
}

export function createNotificationRepository(store: CommandStore): NotificationRepository {
  const s = sqliteSchema.notifications
  const p = postgresSchema.notifications

  return {
    store,
    async current(tx, key) {
      if (tx.kind === 'sqlite') {
        const row = sqliteDb(tx)
          .select()
          .from(s)
          .where(and(eq(s.key, key), or(eq(s.status, 'pending'), isNotNull(s.deliveredAt))))
          .orderBy(desc(s.createdAt), desc(s.id))
          .limit(1)
          .get()
        return row ? toRecord('sqlite', row) : null
      }
      const [row] = await postgresDb(tx)
        .select()
        .from(p)
        .where(and(eq(p.key, key), or(eq(p.status, 'pending'), isNotNull(p.deliveredAt))))
        .orderBy(desc(p.createdAt), desc(p.id))
        .limit(1)
      return row ? toRecord('postgres', row) : null
    },
    async supersede(tx, key) {
      const set = { status: 'superseded', nextAttemptAt: null }
      if (tx.kind === 'sqlite') {
        const { changes } = sqliteDb(tx)
          .update(s)
          .set(set)
          .where(and(eq(s.key, key), eq(s.status, 'pending')))
          .run()
        return changes
      }
      const result = await postgresDb(tx)
        .update(p)
        .set(set)
        .where(and(eq(p.key, key), eq(p.status, 'pending')))
      return result.rowCount ?? 0
    },
    async insert(tx, row) {
      if (tx.kind === 'sqlite') {
        sqliteDb(tx)
          .insert(s)
          .values({
            ...row,
            data: serialiseJson('sqlite', row.data) as string,
            channels: serialiseJson('sqlite', row.channels) as string,
          })
          .run()
        return
      }
      const at = (value: string | null) => (value === null ? null : new Date(value))
      await postgresDb(tx)
        .insert(p)
        .values({
          ...row,
          occurredAt: new Date(row.occurredAt),
          createdAt: new Date(row.createdAt),
          nextAttemptAt: at(row.nextAttemptAt),
          deliveredAt: at(row.deliveredAt),
          failedAt: at(row.failedAt),
        })
    },
    async find(tx, id) {
      if (tx.kind === 'sqlite') {
        const row = sqliteDb(tx).select().from(s).where(eq(s.id, id)).get()
        return row ? toRecord('sqlite', row) : null
      }
      const [row] = await postgresDb(tx).select().from(p).where(eq(p.id, id))
      return row ? toRecord('postgres', row) : null
    },
    async listDue(tx, now, limit) {
      if (tx.kind === 'sqlite') {
        return sqliteDb(tx)
          .select()
          .from(s)
          .where(and(eq(s.status, 'pending'), lte(s.nextAttemptAt, now.toISOString())))
          .orderBy(asc(s.nextAttemptAt), asc(s.id))
          .limit(limit)
          .all()
          .map((row) => toRecord('sqlite', row))
      }
      const rows = await postgresDb(tx)
        .select()
        .from(p)
        .where(and(eq(p.status, 'pending'), lte(p.nextAttemptAt, now)))
        .orderBy(asc(p.nextAttemptAt), asc(p.id))
        .limit(limit)
      return rows.map((row) => toRecord('postgres', row))
    },
    async claim(tx, id, attempts, now, leaseUntil) {
      if (tx.kind === 'sqlite') {
        const [row] = sqliteDb(tx)
          .update(s)
          .set({ attempts: attempts + 1, nextAttemptAt: leaseUntil.toISOString() })
          .where(
            and(
              eq(s.id, id),
              eq(s.status, 'pending'),
              eq(s.attempts, attempts),
              lte(s.nextAttemptAt, now.toISOString()),
            ),
          )
          .returning()
          .all()
        return row ? toRecord('sqlite', row) : null
      }
      const [row] = await postgresDb(tx)
        .update(p)
        .set({ attempts: attempts + 1, nextAttemptAt: leaseUntil })
        .where(
          and(
            eq(p.id, id),
            eq(p.status, 'pending'),
            eq(p.attempts, attempts),
            lte(p.nextAttemptAt, now),
          ),
        )
        .returning()
      return row ? toRecord('postgres', row) : null
    },
    async settle(tx, id, attempts, outcome) {
      const failed = outcome.status === 'failed'
      if (tx.kind === 'sqlite') {
        const iso = outcome.at.toISOString()
        const { changes } = sqliteDb(tx)
          .update(s)
          .set({
            status: outcome.status,
            channels: serialiseJson('sqlite', outcome.channels) as string,
            nextAttemptAt: outcome.nextAttemptAt?.toISOString() ?? null,
            lastError: outcome.lastError,
            ...(outcome.taken && { deliveredAt: sql`coalesce(${s.deliveredAt}, ${iso})` }),
            ...(failed && { failedAt: iso }),
          })
          .where(and(eq(s.id, id), eq(s.status, 'pending'), eq(s.attempts, attempts)))
          .run()
        return changes > 0
      }
      const result = await postgresDb(tx)
        .update(p)
        .set({
          status: outcome.status,
          channels: outcome.channels,
          nextAttemptAt: outcome.nextAttemptAt,
          lastError: outcome.lastError,
          ...(outcome.taken && {
            deliveredAt: sql`coalesce(${p.deliveredAt}, ${outcome.at.toISOString()}::timestamptz)`,
          }),
          ...(failed && { failedAt: outcome.at }),
        })
        .where(and(eq(p.id, id), eq(p.status, 'pending'), eq(p.attempts, attempts)))
      return (result.rowCount ?? 0) > 0
    },
    async failUnsent(tx, id, attempts, now) {
      if (tx.kind === 'sqlite') {
        const iso = now.toISOString()
        const { changes } = sqliteDb(tx)
          .update(s)
          .set({ status: 'failed', failedAt: iso, nextAttemptAt: null })
          .where(
            and(
              eq(s.id, id),
              eq(s.status, 'pending'),
              eq(s.attempts, attempts),
              lte(s.nextAttemptAt, iso),
            ),
          )
          .run()
        return changes > 0
      }
      const result = await postgresDb(tx)
        .update(p)
        .set({ status: 'failed', failedAt: now, nextAttemptAt: null })
        .where(
          and(
            eq(p.id, id),
            eq(p.status, 'pending'),
            eq(p.attempts, attempts),
            lte(p.nextAttemptAt, now),
          ),
        )
      return (result.rowCount ?? 0) > 0
    },
    async failedSince(tx, since) {
      if (tx.kind === 'sqlite') {
        return sqliteDb(tx)
          .select({ failedAt: s.failedAt })
          .from(s)
          .where(and(eq(s.status, 'failed'), gte(s.failedAt, since.toISOString())))
          .all()
          .map((row) => fromTimestamp(row.failedAt))
      }
      const rows = await postgresDb(tx)
        .select({ failedAt: p.failedAt })
        .from(p)
        .where(and(eq(p.status, 'failed'), gte(p.failedAt, since)))
      return rows.map((row) => fromTimestamp(row.failedAt))
    },
    async listNewest(tx, limit) {
      if (tx.kind === 'sqlite') {
        return sqliteDb(tx)
          .select()
          .from(s)
          .orderBy(desc(s.createdAt), desc(s.id))
          .limit(limit)
          .all()
          .map((row) => toRecord('sqlite', row))
      }
      const rows = await postgresDb(tx)
        .select()
        .from(p)
        .orderBy(desc(p.createdAt), desc(p.id))
        .limit(limit)
      return rows.map((row) => toRecord('postgres', row))
    },
  }
}
