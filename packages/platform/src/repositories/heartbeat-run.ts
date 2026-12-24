import { and, asc, desc, eq, gte, type SQL } from 'drizzle-orm'
import { v7 as uuidv7 } from 'uuid'
import type { HeartbeatRun } from '@nymbalhq/types'
import {
  postgresDb,
  sqliteDb,
  type CommandStore,
  type SqliteClient,
  type ReadTx,
  type StoreRepository,
  type Tx,
} from '../db/command-store.js'
import * as sqliteSchema from '../db/schema/sqlite.js'
import * as postgresSchema from '../db/schema/postgres.js'
import { fromTimestamp, parseJson, serialiseJson } from './json.js'

export interface HeartbeatRunRecord extends HeartbeatRun {
  id: string
}

export interface HeartbeatRunRepository extends StoreRepository {
  /** Records one check's result; its id. */
  insert(tx: Tx, run: HeartbeatRun): Promise<string>
  /** The checks that started at or after `since`, oldest first. */
  listSince(tx: ReadTx, since: Date): Promise<HeartbeatRunRecord[]>
  /** The newest `limit` runs, by `startedAt` then `id`, newest first. */
  listNewest(tx: ReadTx, limit: number): Promise<HeartbeatRunRecord[]>
  /** The newest run of `check`, by `startedAt` then `id`; null when it has none. */
  newestOf(tx: ReadTx, check: HeartbeatRun['check']): Promise<HeartbeatRunRecord | null>
  /** Each check that has a run, by name: its newest run, and when its newest `ok` run started (null: never). */
  checks(
    tx: ReadTx,
  ): Promise<Array<{ check: string; last: HeartbeatRunRecord; lastOkAt: string | null }>>
}

function toRecord(kind: 'sqlite' | 'postgres', row: Record<string, unknown>): HeartbeatRunRecord {
  const optional = <K extends string>(key: K, value: unknown) =>
    value == null ? {} : ({ [key]: value } as Record<K, never>)
  const unsettled = parseJson<string[] | null>(kind, row.unsettled, null)
  return {
    id: String(row.id),
    check: row.checkName as HeartbeatRun['check'],
    status: row.status as HeartbeatRun['status'],
    detail: String(row.detail),
    startedAt: fromTimestamp(row.startedAt),
    durationMs: Number(row.durationMs),
    ...optional('step', row.step),
    ...optional('orderNumber', row.orderNumber),
    ...optional('paymentId', row.paymentId),
    ...optional('refund', row.refund),
    ...optional('unsettled', unsettled),
  }
}

export function createHeartbeatRunRepository(store: CommandStore): HeartbeatRunRepository {
  const s = sqliteSchema.heartbeatRuns
  const p = postgresSchema.heartbeatRuns
  // The two tables have the same columns and both builders are awaited, so a read that needs no dialect's own
  // conversion is written once, typed as SQLite's.
  const reads = (tx: ReadTx) =>
    tx.kind === 'sqlite'
      ? { db: sqliteDb(tx), t: s }
      : { db: postgresDb(tx) as unknown as SqliteClient, t: p as unknown as typeof s }

  return {
    store,
    async insert(tx, run) {
      const id = uuidv7()
      const row = {
        id,
        checkName: run.check,
        status: run.status,
        step: run.step ?? null,
        detail: run.detail,
        durationMs: run.durationMs,
        orderNumber: run.orderNumber ?? null,
        paymentId: run.paymentId ?? null,
        refund: run.refund ?? null,
      }
      if (tx.kind === 'sqlite') {
        sqliteDb(tx)
          .insert(s)
          .values({
            ...row,
            startedAt: new Date(run.startedAt).toISOString(),
            unsettled:
              run.unsettled === undefined
                ? null
                : (serialiseJson('sqlite', run.unsettled) as string),
          })
          .run()
        return id
      }
      await postgresDb(tx)
        .insert(p)
        .values({ ...row, startedAt: new Date(run.startedAt), unsettled: run.unsettled ?? null })
      return id
    },
    async listSince(tx, since) {
      if (tx.kind === 'sqlite') {
        return sqliteDb(tx)
          .select()
          .from(s)
          .where(gte(s.startedAt, since.toISOString()))
          .orderBy(asc(s.startedAt), asc(s.id))
          .all()
          .map((row) => toRecord('sqlite', row))
      }
      const rows = await postgresDb(tx)
        .select()
        .from(p)
        .where(gte(p.startedAt, since))
        .orderBy(asc(p.startedAt), asc(p.id))
      return rows.map((row) => toRecord('postgres', row))
    },
    async listNewest(tx, limit) {
      const { db, t } = reads(tx)
      const rows = await db.select().from(t).orderBy(desc(t.startedAt), desc(t.id)).limit(limit)
      return rows.map((row) => toRecord(tx.kind, row))
    },
    async newestOf(tx, check) {
      const { db, t } = reads(tx)
      const [row] = await db
        .select()
        .from(t)
        .where(eq(t.checkName, check))
        .orderBy(desc(t.startedAt), desc(t.id))
        .limit(1)
      return row === undefined ? null : toRecord(tx.kind, row)
    },
    async checks(tx) {
      // A handful of checks, each read on the (check, started) index: its newest run, and its newest ok one.
      const { db, t } = reads(tx)
      const newest = (where: SQL | undefined) =>
        db.select().from(t).where(where).orderBy(desc(t.startedAt), desc(t.id)).limit(1)
      const names = await db.selectDistinct({ name: t.checkName }).from(t).orderBy(asc(t.checkName))
      const found: Array<{ check: string; last: HeartbeatRunRecord; lastOkAt: string | null }> = []
      // In sequence: a Postgres transaction is one connection, which runs one query at a time.
      for (const { name } of names) {
        const [last] = await newest(eq(t.checkName, name))
        const [ok] = await newest(and(eq(t.checkName, name), eq(t.status, 'ok')))
        found.push({
          check: name,
          last: toRecord(tx.kind, last!),
          lastOkAt: ok === undefined ? null : fromTimestamp(ok.startedAt),
        })
      }
      return found
    },
  }
}
