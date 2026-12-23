import { asc, gte } from 'drizzle-orm'
import { v7 as uuidv7 } from 'uuid'
import type { HeartbeatRun } from '@nymbalhq/types'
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

export interface HeartbeatRunRecord extends HeartbeatRun {
  id: string
}

export interface HeartbeatRunRepository extends StoreRepository {
  /** Records one check's result; its id. */
  insert(tx: Tx, run: HeartbeatRun): Promise<string>
  /** The checks that started at or after `since`, oldest first. */
  listSince(tx: ReadTx, since: Date): Promise<HeartbeatRunRecord[]>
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
  }
}
