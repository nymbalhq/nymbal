import { randomUUID } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import fc from 'fast-check'
import { v7 as uuidv7 } from 'uuid'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createCommandStore } from '../../../src/db/command-store.js'
import { runMigrations } from '../../../src/db/migrate.js'
import { MIGRATIONS_ROOT, kernelConfig, type Dialect, type Kernel } from '../kernel.js'
import { openRaw, writeUnserved, type RawReader } from '../raw.js'

// Invariant: at most one review per (product, customer) with a customer, any number with none, held by the reviews
// table itself rather than by the one writer that takes a lock. Inserts go straight through the review repository,
// each in its own transaction, so nothing but the store can refuse a second review of a pair.

const INDEX = 'reviews_product_customer_unique'
const NOT_NULL_PREDICATE = /customer_id"?\)?\s+IS\s+NOT\s+NULL/i
const UNIQUE_VIOLATION = 'unique violation'

export interface ReviewsPairUniqueSuiteOptions {
  /** A kernel migrated to the head. */
  start: () => Promise<Kernel>
  /** A fresh, empty database: its target and how to drop it afterwards. */
  fresh: () => Promise<{ target: string; drop(): Promise<void> }>
  /** fast-check runs of the generated inserts. */
  propertyRuns: number
}

/** What the store answered an insert with: stored, the driver's unique violation, or anything else verbatim. */
function refusalOf(err: unknown): string {
  // Drivers and the query builder may wrap the database error; its code is on the error or one of its causes.
  let e: unknown = err
  for (let depth = 0; depth < 5 && typeof e === 'object' && e !== null; depth += 1) {
    const code = (e as { code?: unknown }).code
    if (code === 'SQLITE_CONSTRAINT_UNIQUE' || code === '23505') return UNIQUE_VIOLATION
    e = (e as { cause?: unknown }).cause
  }
  return `other: ${err instanceof Error ? err.message : String(err)}`
}

interface Row {
  id: string
  product_id: string
  customer_id: string | null
}

async function rowsOf(raw: RawReader, productIds: readonly string[]): Promise<Row[]> {
  return raw.rows<Row>(
    `SELECT id, product_id, customer_id FROM reviews WHERE product_id IN (${productIds
      .map(() => '?')
      .join(', ')}) ORDER BY id`,
    [...productIds],
  )
}

interface Found {
  table: string
  columns: string[]
  unique: boolean
  predicate: string
}

async function indexOf(dialect: Dialect, raw: RawReader): Promise<Found | null> {
  if (dialect === 'sqlite') {
    const [row] = await raw.rows<{ tbl_name: string; sql: string }>(
      "SELECT tbl_name, sql FROM sqlite_master WHERE type = 'index' AND name = ?",
      [INDEX],
    )
    if (row === undefined) return null
    const columns = await raw.rows<{ seqno: number; name: string }>(`PRAGMA index_info('${INDEX}')`)
    const listed = await raw.rows<{ name: string; unique: number }>(
      `PRAGMA index_list('${row.tbl_name}')`,
    )
    return {
      table: row.tbl_name,
      columns: [...columns].sort((a, b) => a.seqno - b.seqno).map((c) => c.name),
      unique: Number(listed.find((l) => l.name === INDEX)?.unique) === 1,
      predicate: /\bwhere\b(.*)$/is.exec(row.sql)?.[1]?.trim() ?? '',
    }
  }
  const [row] = await raw.rows<{ table: string; unique: boolean; predicate: string | null }>(
    `SELECT t.relname AS table, ix.indisunique AS unique, pg_get_expr(ix.indpred, ix.indrelid) AS predicate
       FROM pg_index ix JOIN pg_class i ON i.oid = ix.indexrelid JOIN pg_class t ON t.oid = ix.indrelid
      WHERE i.relname = ?`,
    [INDEX],
  )
  if (row === undefined) return null
  const columns = await raw.rows<{ name: string }>(
    `SELECT a.attname AS name
       FROM pg_index ix JOIN pg_class i ON i.oid = ix.indexrelid
       JOIN pg_attribute a ON a.attrelid = ix.indrelid AND a.attnum = ANY(ix.indkey)
      WHERE i.relname = ?
      ORDER BY array_position(ix.indkey::int2[], a.attnum)`,
    [INDEX],
  )
  return {
    table: row.table,
    columns: columns.map((c) => c.name),
    unique: row.unique,
    predicate: row.predicate ?? '',
  }
}

interface Journal {
  entries: Array<{ idx: number; tag: string; when: number }>
}

const journalOf = (dialect: Dialect): Journal =>
  JSON.parse(
    readFileSync(join(MIGRATIONS_ROOT, dialect, 'meta', '_journal.json'), 'utf8'),
  ) as Journal

/** The journal entries whose SQL creates the pair index. */
function indexEntries(dialect: Dialect): Journal['entries'] {
  return journalOf(dialect).entries.filter((entry) =>
    readFileSync(join(MIGRATIONS_ROOT, dialect, `${entry.tag}.sql`), 'utf8').includes(INDEX),
  )
}

/** A copy of the migrations folder holding every entry before `idx`. */
function migrationsBefore(dialect: Dialect, idx: number): { root: string; drop(): void } {
  const root = mkdtempSync(join(tmpdir(), 'reviews-pair-migrations-'))
  const from = join(MIGRATIONS_ROOT, dialect)
  const to = join(root, dialect)
  mkdirSync(join(to, 'meta'), { recursive: true })
  const journal = journalOf(dialect)
  journal.entries = journal.entries.filter((entry) => entry.idx < idx)
  for (const entry of journal.entries) {
    cpSync(join(from, `${entry.tag}.sql`), join(to, `${entry.tag}.sql`))
  }
  writeFileSync(join(to, 'meta', '_journal.json'), JSON.stringify(journal))
  return { root, drop: () => rmSync(root, { recursive: true, force: true }) }
}

async function migrate(dialect: Dialect, target: string, root: string): Promise<void> {
  const store = createCommandStore(
    kernelConfig(dialect),
    dialect === 'sqlite' ? { sqlitePath: target } : { postgresUrl: target },
  )
  try {
    await runMigrations(store, { migrationsRoot: root })
  } finally {
    await store.close()
  }
}

const insertArb = fc.record({
  product: fc.integer({ min: 0, max: 2 }),
  customer: fc.option(fc.integer({ min: 0, max: 2 }), { nil: null, freq: 3 }),
})

export function reviewsPairUniqueSuite(
  dialect: Dialect,
  opts: ReviewsPairUniqueSuiteOptions,
): void {
  describe(`the reviews table holds one review per customer and product (${dialect})`, () => {
    let k: Kernel
    let raw: RawReader

    beforeAll(async () => {
      k = await opts.start()
      raw = openRaw(k.dialect, k.target)
    }, 60_000)

    afterAll(async () => {
      await raw?.close()
      await k?.close()
    })

    // Kills: no unique index on (product_id, customer_id), so a writer that skips the adapter's lock stores a second
    // review of a pair; or an index that is not partial, so a second review with no customer is refused.
    it(`AC-1: property: inserts straight through the review repository store every review except a second one of a stored (product, customer) pair, which the store refuses with a unique violation and leaves the table as it was (${dialect})`, async () => {
      await fc.assert(
        fc.asyncProperty(fc.array(insertArb, { minLength: 1, maxLength: 12 }), async (inserts) => {
          const products = [0, 1, 2].map(() => `pair-product-${randomUUID()}`)
          const customers = [0, 1, 2].map(() => `pair-customer-${randomUUID()}`)
          const stored: string[] = []
          const pairs = new Set<string>()

          for (const [i, insert] of inserts.entries()) {
            const productId = products[insert.product]!
            const customerId = insert.customer === null ? null : customers[insert.customer]!
            const pair = customerId === null ? null : `${productId}|${customerId}`
            const expected = pair !== null && pairs.has(pair) ? UNIQUE_VIOLATION : 'stored'
            const id = uuidv7()

            const outcome = await k.store
              .transaction((tx) =>
                k.repos.review.insert(tx, {
                  id,
                  productId,
                  customerId,
                  orderId: null,
                  rating: 1 + (i % 5),
                  title: `Review ${i}`,
                  body: 'Written past the adapter.',
                  moderationStatus: 'approved',
                  submittedAt: new Date(),
                }),
              )
              .then(() => 'stored', refusalOf)

            const label = `insert ${i} of ${JSON.stringify(inserts)}`
            expect(outcome, label).toBe(expected)
            if (outcome === 'stored') {
              stored.push(id)
              if (pair !== null) pairs.add(pair)
            }
            expect(
              (await rowsOf(raw, products)).map((r) => r.id),
              `${label}: the table after it`,
            ).toEqual([...stored].sort())
          }

          const rows = await rowsOf(raw, products)
          const perPair = new Map<string, number>()
          for (const r of rows.filter((row) => row.customer_id !== null)) {
            const pair = `${r.product_id}|${r.customer_id}`
            perPair.set(pair, (perPair.get(pair) ?? 0) + 1)
          }
          expect(Math.max(0, ...perPair.values())).toBeLessThanOrEqual(1)
          expect(rows.filter((r) => r.customer_id === null).length).toBe(
            inserts.filter((insert) => insert.customer === null).length,
          )
        }),
        { numRuns: opts.propertyRuns },
      )
    }, 180_000)

    // Kills: the index declared in the schema with no migration creating it (stores get it from migrations only), or
    // created plain, on one column, or without its predicate.
    it(`AC-2: a store migrated from nothing has ${INDEX} on reviews(product_id, customer_id), unique and partial on customer_id IS NOT NULL (${dialect})`, async () => {
      const db = await opts.fresh()
      const fresh = openRaw(dialect, db.target)
      try {
        await migrate(dialect, db.target, MIGRATIONS_ROOT)

        const found = await indexOf(dialect, fresh)

        expect(found, `${INDEX} after the head migration`).not.toBeNull()
        expect([found!.table, found!.columns, found!.unique]).toEqual([
          'reviews',
          ['product_id', 'customer_id'],
          true,
        ])
        expect(found!.predicate).toMatch(NOT_NULL_PREDICATE)
      } finally {
        await fresh.close()
        await db.drop()
      }
    })

    // Kills: a migration that rewrites or empties the reviews table, or one whose index is not partial and so fails on
    // a store holding two reviews of one product with no customer (an import's).
    it(`AC-2: a store at the migration before the index, holding reviews of distinct pairs and two with no customer of one product, migrates to the head with every row kept (${dialect})`, async () => {
      const entries = indexEntries(dialect)
      expect(
        entries.map((entry) => entry.tag),
        `journal entries creating ${INDEX}`,
      ).toHaveLength(1)
      const db = await opts.fresh()
      const before = migrationsBefore(dialect, entries[0]!.idx)
      const reader = openRaw(dialect, db.target)
      try {
        await migrate(dialect, db.target, before.root)
        const [p1, p2] = ['p1', 'p2'].map((p) => `${p}-${randomUUID()}`) as [string, string]
        const [c1, c2] = ['c1', 'c2'].map((c) => `${c}-${randomUUID()}`) as [string, string]
        const seeded: Array<[string, string | null]> = [
          [p1, c1],
          [p1, c2],
          [p2, c1],
          [p1, null],
          [p1, null],
        ]
        for (const [i, [productId, customerId]] of seeded.entries()) {
          await writeUnserved(
            dialect,
            db.target,
            `INSERT INTO reviews (id, product_id, customer_id, order_id, rating, title, body, moderation_status, submitted_at)
             VALUES (?, ?, ?, NULL, ?, ?, '', 'approved', ?)`,
            [
              uuidv7(),
              productId,
              customerId,
              1 + i,
              `Before ${i}`,
              new Date(Date.now() - i * 1000).toISOString(),
            ],
          )
        }
        const atRelease = await reader.rows<Record<string, unknown>>(
          'SELECT * FROM reviews ORDER BY id',
        )
        expect(atRelease.length, 'rows seeded before the head migration').toBe(seeded.length)

        await migrate(dialect, db.target, MIGRATIONS_ROOT)

        expect(await reader.rows('SELECT * FROM reviews ORDER BY id')).toEqual(atRelease)
        expect((await indexOf(dialect, reader))?.unique, `${INDEX} after the head migration`).toBe(
          true,
        )
      } finally {
        await reader.close()
        before.drop()
        await db.drop()
      }
    })
  })
}
