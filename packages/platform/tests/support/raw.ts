import Database from 'better-sqlite3'
import pg from 'pg'
import { rawClients, sqliteTurn, type CommandStore } from '../../src/db/command-store.js'
import type { Relay } from '../../src/events/relay.js'
import type { Dialect } from './kernel.js'

// A second connection to the kernel's database: committed state, read without the kernel's store, repositories or
// transaction context. SQL is written with `?` placeholders; Postgres gets them renumbered to `$n`.

export interface RawReader {
  rows<T>(sql: string, params?: unknown[]): Promise<T[]>
  one<T>(sql: string, params?: unknown[]): Promise<T>
  count(table: string, where?: string, params?: unknown[]): Promise<number>
  close(): Promise<void>
}

function positional(sql: string): string {
  let n = 0
  return sql.replace(/\?/g, () => `$${(n += 1)}`)
}

export function openRaw(dialect: Dialect, target: string): RawReader {
  const pool =
    dialect === 'postgres' ? new pg.Pool({ connectionString: target, max: 2 }) : undefined

  async function rows<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    if (pool !== undefined) {
      const result = await pool.query(positional(sql), params)
      return result.rows as T[]
    }
    // A fresh read-only connection per query: it sees only what the kernel's connection has committed (WAL).
    const db = new Database(target, { readonly: true, fileMustExist: true })
    try {
      return db.prepare(sql).all(...params) as T[]
    } finally {
      db.close()
    }
  }

  return {
    rows,
    async one<T>(sql: string, params?: unknown[]) {
      const [row] = await rows<T>(sql, params)
      if (row === undefined) throw new Error(`no row for: ${sql}`)
      return row
    },
    async count(table, where, params = []) {
      const sql = `SELECT count(*) AS n FROM ${table}${where ? ` WHERE ${where}` : ''}`
      const [row] = await rows<{ n: number | string }>(sql, params)
      return Number(row!.n)
    },
    async close() {
      await pool?.end()
    },
  }
}

/** What `writeRaw` needs of a kernel. */
export interface RawTarget {
  dialect: Dialect
  target: string
  app: { relay: Pick<Relay, 'drain'>; platform: { commandStore: CommandStore } }
}

/**
 * One write on a connection of its own to a running kernel's database, for a state the services will not make. On
 * SQLite a second connection waits for the lock with the thread asleep, so a transaction the kernel has open can never
 * commit and the write fails with SQLITE_BUSY. So the relay's pass (no command waits for it) finishes first, and the
 * write then takes the store's turn: a drain can answer while the pass a handler asked for is starting. Not from
 * inside a read or transaction of the store, which the drain would wait on for good: `writeUnserved` there.
 */
export async function writeRaw(k: RawTarget, sql: string, params: unknown[] = []): Promise<void> {
  await k.app.relay.drain()
  const write = () => writeUnserved(k.dialect, k.target, sql, params)
  const clients = rawClients(k.app.platform.commandStore)
  await (clients.kind === 'sqlite' ? sqliteTurn(clients.raw, write) : write())
}

/** `writeRaw` at once: for a database no kernel is running on, or a caller inside the store's own read. */
export async function writeUnserved(
  dialect: Dialect,
  target: string,
  sql: string,
  params: unknown[] = [],
): Promise<void> {
  if (dialect === 'sqlite') {
    const db = new Database(target)
    try {
      db.prepare(sql).run(...params)
    } finally {
      db.close()
    }
    return
  }
  const client = new pg.Client({ connectionString: target })
  await client.connect()
  try {
    await client.query(positional(sql), params)
  } finally {
    await client.end()
  }
}

/** The stock column of one variant, as a second connection sees it. */
export async function stockOf(raw: RawReader, variantId: string): Promise<number> {
  const row = await raw.one<{ stock: number }>('SELECT stock FROM variants WHERE id = ?', [
    variantId,
  ])
  return Number(row.stock)
}
