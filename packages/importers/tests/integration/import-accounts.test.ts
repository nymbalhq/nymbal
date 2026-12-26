import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  formatReport,
  planWooCommerceImport,
  rollbackImport,
  writePlan,
  type ExistingStoreLookup,
  type ImportEntity,
  type ImportReport,
} from '@nymbalhq/importers'
import { WC_URL } from './support/import-env.js'
import { importStore, openStoreApp, type StoreApp } from './support/store-app.js'
import { wooStoreFetch, type Rec, type WooStore } from './support/woo-store.js'
import {
  CHANGED_AT,
  SINCE,
  customer,
  order,
  runOver,
  sinceForAll,
  stateOf,
} from './support/woo-delta.js'

// Which account of the store an imported order may join, on whole stores built from the platform's dist through
// createApp (`pnpm build` first): the store already holds an account at a source customer's address, made one of the
// ways an account is made. Only one the import made, or whose owner followed a mailed link, takes the old orders.

afterEach(() => {
  vi.unstubAllGlobals()
})

const PASSWORD = 'a long enough store password 42'
const ENTITIES: ImportEntity[] = ['customers', 'orders']

/** How the store came by the account at a source customer's address, and whether the import may use it. */
const ACCOUNTS = {
  none: { joins: true },
  'confirmed by a link': { joins: true },
  'waiting to confirm': { joins: false },
  'made with confirmation off': { joins: false },
  "an admin's": { joins: false },
  'imported from this customer': { joins: true },
  'imported from this customer, password set since': { joins: true },
  'imported from another customer': { joins: true },
  'imported from another customer, password set since': { joins: true },
} as const
type Account = keyof typeof ACCOUNTS
const KINDS = Object.keys(ACCOUNTS) as Account[]

type Row = Record<string, unknown>

const customerRows = (env: StoreApp) => env.rows<Row>('SELECT * FROM customers ORDER BY id')
const orderRows = (env: StoreApp) =>
  env.rows<{ id: string; customer_id: string | null; order_number: string }>(
    'SELECT id, customer_id, order_number FROM orders ORDER BY order_number',
  )

// The mail handler writes a link's row, a hash of its token; a test that is not about the mail writes it directly.
async function link(
  env: StoreApp,
  kind: 'passwordResetToken' | 'emailVerificationToken',
  customerId: string,
): Promise<string> {
  const token = randomUUID()
  await env.app.platform.commandStore.transaction((tx) =>
    env.app.repos[kind].insert(tx, {
      id: randomUUID(),
      customerId,
      tokenHash: createHash('sha256').update(token).digest('hex'),
      expiresAt: new Date(Date.now() + 15 * 60_000),
      createdAt: new Date(),
    }),
  )
  return token
}

const confirmByLink = async (env: StoreApp, id: string) =>
  env.app.services.auth.verifyEmail(await link(env, 'emailVerificationToken', id))
const setPasswordByLink = async (env: StoreApp, id: string) =>
  env.app.services.auth.resetPassword(await link(env, 'passwordResetToken', id), PASSWORD)

/** The id of the account at `email`, which must be there. */
async function idAt(env: StoreApp, email: string): Promise<string> {
  const found = await env.app.platform.commandStore.read((tx) =>
    env.app.repos.customer.findByEmail(tx, email),
  )
  if (found === null) throw new Error(`no account at ${email}`)
  return found.id
}

/** Makes the account the way `kind` says; its id, or null for none. */
async function hold(
  env: StoreApp,
  kind: Account,
  email: string,
  wcId: number,
): Promise<string | null> {
  const { auth } = env.app.services
  const signUp = async () => {
    await auth.signUp({ email, password: PASSWORD, firstName: 'Store', lastName: 'Own' })
    return idAt(env, email)
  }
  const imported = async (from: number) =>
    (await auth.importCustomer({ email, metadata: { woocommerce: { customerId: from } } })).id
  switch (kind) {
    case 'none':
      return null
    case 'confirmed by a link': {
      const id = await signUp()
      await confirmByLink(env, id)
      return id
    }
    case 'waiting to confirm':
      return signUp()
    case 'made with confirmation off':
      return (await auth.register({ email, password: PASSWORD })).customer.id
    case "an admin's": {
      const id = randomUUID()
      const now = new Date()
      await env.app.platform.commandStore.transaction((tx) =>
        env.app.repos.customer.insert(tx, {
          id,
          email,
          passwordHash: 'not a hash anyone can match',
          roles: ['admin'],
          createdAt: now,
          updatedAt: now,
        }),
      )
      return id
    }
    case 'imported from this customer':
      return imported(wcId)
    case 'imported from another customer':
      return imported(wcId + 9_000)
    case 'imported from this customer, password set since': {
      const id = await imported(wcId)
      await setPasswordByLink(env, id)
      return id
    }
    case 'imported from another customer, password set since': {
      const id = await imported(wcId + 9_000)
      await setPasswordByLink(env, id)
      return id
    }
  }
}

/** A source customer whose address is written with capitals, as a shopper may have typed it. */
function sourceCustomer(id: number, addressOf = id): Rec {
  const email = `C${addressOf}@Example.com`
  const made = customer(id)
  return { ...made, email, billing: { ...(made['billing'] as Rec), email } }
}
const storeEmail = (id: number) => `c${id}@example.com`

const source = (customers: Rec[], orders: Rec[]): WooStore => ({
  categories: [],
  products: [],
  variations: {},
  customers,
  orders,
  reviews: [],
})

const importInto = (env: StoreApp, store: WooStore, fresh = false) =>
  importStore(env, { store, gdpr: false, entities: ENTITIES, fresh })

const customerWarnings = (report: ImportReport) =>
  report.warnings.filter((w) => w.phase === 'customers')

/** The accounts a store holds, one per source customer (ids from 1), each customer with some orders. */
const arbHeld = fc
  .tuple(
    fc.shuffledSubarray(KINDS, { minLength: 4 }),
    fc.array(fc.integer({ min: 1, max: 2 }), {
      minLength: KINDS.length,
      maxLength: KINDS.length,
    }),
  )
  .map(([kinds, orders]) => kinds.map((kind, i) => ({ kind, wcId: i + 1, orders: orders[i]! })))
const arbPolicy = fc.constantFrom('required' as const, 'off' as const)

const ordersOf = (held: ReadonlyArray<{ wcId: number; orders: number }>): Rec[] =>
  held.flatMap(({ wcId, orders }) =>
    Array.from({ length: orders }, (_, n) => order(50_000 + wcId * 10 + n, 999, wcId)),
  )

describe('AC-1: the account an imported order joins', () => {
  // Kills: the import taking whichever account holds the address, so a stranger's or an admin's shows a shopper's
  // orders; the import's own account told by its password, or by this run's source id.
  it("AC-1: property: whatever accounts the store holds at the source customers' addresses and whatever its confirmation policy, each order has the account that is confirmed or the import's own and none otherwise, a customer is made exactly where no account was, no account's row changes, and the report counts the joined and names each account left alone once, without an address", async () => {
    await fc.assert(
      fc.asyncProperty(arbHeld, arbPolicy, async (cases, verification) => {
        const env = await openStoreApp({ verification })
        try {
          const held = new Map<number, string | null>()
          for (const { kind, wcId } of cases) {
            held.set(wcId, await hold(env, kind, storeEmail(wcId), wcId))
          }
          await env.app.relay.drain()
          const before = customerRows(env)

          const report = await importInto(
            env,
            source(
              cases.map(({ wcId }) => sourceCustomer(wcId)),
              ordersOf(cases),
            ),
          )
          await env.app.relay.drain()

          expect(report.errors).toEqual([])
          const after = customerRows(env)
          const had = new Set(before.map((r) => r['id']))
          expect(after.filter((r) => had.has(r['id']))).toEqual(before)
          const made = after.filter((r) => !had.has(r['id']))
          const unheld = cases.filter(({ kind }) => kind === 'none')
          expect(made.map((r) => r['email']).sort()).toEqual(
            unheld.map(({ wcId }) => storeEmail(wcId)).sort(),
          )

          const accountOf = ({ kind, wcId }: { kind: Account; wcId: number }) => {
            if (!ACCOUNTS[kind].joins) return null
            return held.get(wcId) ?? made.find((r) => r['email'] === storeEmail(wcId))!['id']
          }
          const { wcToNymbalOrder } = await stateOf(env)
          const rows = orderRows(env)
          expect(
            cases.map((c) => ({
              ...c,
              on: rows
                .filter((r) => ordersOf([c]).some((o) => wcToNymbalOrder[String(o['id'])] === r.id))
                .map((r) => r.customer_id),
            })),
          ).toEqual(cases.map((c) => ({ ...c, on: Array(c.orders).fill(accountOf(c)) })))

          const leftAlone = cases.filter(({ kind }) => !ACCOUNTS[kind].joins)
          expect(report.imported.customers).toBe(cases.length - leftAlone.length)
          const warned = customerWarnings(report)
          expect(warned.map((w) => w.id).sort()).toEqual(
            leftAlone.map(({ wcId }) => String(wcId)).sort(),
          )
          for (const { message } of warned) {
            expect(message).toMatch(/left alone.*their orders have no account/)
          }
          const written = formatReport(report, 'store').toLowerCase()
          expect(cases.filter(({ wcId }) => written.includes(storeEmail(wcId)))).toEqual([])
        } finally {
          await env.close()
        }
      }),
      { numRuns: 10 },
    )
  }, 300_000)
})

describe('AC-2: importing twice, and taking an import back', () => {
  // Kills: a customer left alone warned about at each run, or an order written again because it has no account.
  it('AC-2: run again on the same state, plainly and as a delta that lists every customer again, the import leaves the same customers and orders, and one warning for the account left alone', async () => {
    const env = await openStoreApp()
    try {
      await hold(env, 'made with confirmation off', storeEmail(1), 1)
      const store = source([sourceCustomer(1), sourceCustomer(2)], [order(50_001, 999, 1)])
      await importInto(env, store)
      const [customers, orders] = [customerRows(env), orderRows(env)]

      const plain = await importInto(env, store)
      const { report: delta } = await runOver(env, {
        store,
        gdpr: false,
        entities: ENTITIES,
        since: sinceForAll(SINCE),
      })

      expect(customerRows(env)).toEqual(customers)
      expect(orderRows(env)).toEqual(orders)
      expect(orders.map((o) => o.customer_id)).toEqual([null])
      expect([plain, delta!].map((r) => customerWarnings(r).map((w) => w.id))).toEqual([
        ['1'],
        ['1'],
      ])
    } finally {
      await env.close()
    }
  }, 120_000)

  // Kills: an account left alone once being left alone for ever, or the later run moving the earlier orders.
  it('AC-2: once the account has followed its link, a delta gives it the orders it brings, leaves the earlier ones with no account, and counts the customer', async () => {
    const env = await openStoreApp({ verification: 'required' })
    try {
      const account = await hold(env, 'waiting to confirm', storeEmail(1), 1)
      const store = source([sourceCustomer(1)], [order(50_001, 999, 1)])
      const first = await importInto(env, store)
      await confirmByLink(env, account!)

      const later = order(50_002, 999, 1, { date_modified_gmt: CHANGED_AT })
      const { report } = await runOver(env, {
        store: { ...store, orders: [...store.orders, later] },
        gdpr: false,
        entities: ENTITIES,
        since: sinceForAll(SINCE),
      })

      expect(orderRows(env).map((o) => [o.order_number, o.customer_id])).toEqual([
        ['WC-50001', null],
        ['WC-50002', account],
      ])
      expect(report!.imported.customers).toBe(first.imported.customers + 1)
    } finally {
      await env.close()
    }
  }, 120_000)

  // Kills: the import's own account told by its password, so a shopper who set one is left alone by a fresh run.
  it("AC-2: a --fresh run over a store holding the import joins a shopper who has set a password since, keeps each order's id and account, and warns of nothing", async () => {
    const env = await openStoreApp()
    try {
      const store = source(
        [sourceCustomer(1), sourceCustomer(2)],
        [order(50_001, 999, 1), order(50_002, 999, 2)],
      )
      const first = await importInto(env, store)
      await setPasswordByLink(env, await idAt(env, storeEmail(1)))
      const [customers, orders] = [customerRows(env), orderRows(env)]

      const again = await importInto(env, store, true)

      expect(again.errors).toEqual([])
      expect(customerRows(env)).toEqual(customers)
      expect(orderRows(env)).toEqual(orders)
      expect((await stateOf(env)).wcToNymbalCustomer['1']).toBe(orders[0]!.customer_id)
      expect(again.imported).toEqual(first.imported)
      expect(customerWarnings(again)).toEqual([])
    } finally {
      await env.close()
    }
  }, 120_000)

  // Kills: a rollback that removes or rewrites an account of the store's own, joined or not.
  it('AC-2: after an import that joined a confirmed account and left another alone, a rollback leaves both rows as they were before the import and none of its orders', async () => {
    const env = await openStoreApp()
    try {
      const confirmed = await hold(env, 'confirmed by a link', storeEmail(1), 1)
      await hold(env, 'made with confirmation off', storeEmail(2), 2)
      await env.app.relay.drain()
      const before = customerRows(env)
      await importInto(
        env,
        source(
          [sourceCustomer(1), sourceCustomer(2), sourceCustomer(3)],
          [order(50_001, 999, 1), order(50_002, 999, 2)],
        ),
      )
      const joined = orderRows(env).map((o) => o.customer_id)

      await rollbackImport(
        { statePath: env.statePath, confirm: async () => true },
        { services: env.app.services, repos: env.app.repos },
      )

      expect(joined).toEqual([confirmed, null])
      expect(customerRows(env)).toEqual(before)
      expect(orderRows(env)).toEqual([])
    } finally {
      await env.close()
    }
  }, 120_000)
})

describe('AC-3: the plan says which accounts the import joins', () => {
  /** What the store holds, asked as the plan asks it. */
  function lookupOn(env: StoreApp): ExistingStoreLookup {
    const no = async () => false
    return {
      productSlugExists: no,
      skuExists: no,
      categorySlugExists: no,
      orderNumberExists: no,
      customerAt: (email) =>
        env.app.platform.commandStore.read((tx) => env.app.repos.customer.findByEmail(tx, email)),
    }
  }

  // Kills: a plan that promises "links to the existing customer" for an account the run leaves alone, counts that
  // customer as imported, or takes a second source customer at the address for one the import has just made.
  it('AC-3: property: over the same accounts, some addresses held by two source customers, the plan links the customers the run then joins, leaves alone the ones it leaves, counts those as skipped, and its file says which', async () => {
    await fc.assert(
      fc.asyncProperty(arbHeld, arbPolicy, fc.nat(), async (cases, verification, pick) => {
        const env = await openStoreApp({ verification })
        const dir = await mkdtemp(join(tmpdir(), 'nymbal-account-plan-'))
        try {
          for (const { kind, wcId } of cases) await hold(env, kind, storeEmail(wcId), wcId)
          const twin = { wcId: 100, of: cases[pick % cases.length]!.wcId }
          const store = source(
            [...cases.map(({ wcId }) => sourceCustomer(wcId)), sourceCustomer(twin.wcId, twin.of)],
            [...ordersOf(cases), order(60_000, 999, twin.wcId)],
          )

          vi.stubGlobal('fetch', wooStoreFetch(store).fetch)
          const plan = await planWooCommerceImport(
            {
              credentials: { url: WC_URL, consumerKey: 'ck_test', consumerSecret: 'cs_test' },
              entities: ENTITIES,
              gdpr: false,
              currency: 'GBP',
              concurrency: 1,
            },
            { existing: lookupOn(env) },
          )
          vi.unstubAllGlobals()
          const report = await importInto(env, store)

          expect(plan.existingStore).toBe('checked')
          const planned = (outcome: string) =>
            plan.collisions
              .filter((c) => c.kind === 'customer-email' && c.outcome === outcome)
              .flatMap((c) => c.sourceIds)
              .sort()
          const joined = Object.keys((await stateOf(env)).wcToNymbalCustomer)
          const left = customerWarnings(report).map((w) => w.id!)
          expect(planned('left-alone')).toEqual([...left].sort())
          expect(planned('links-existing').filter((id) => !joined.includes(id))).toEqual([])
          expect(
            cases
              .filter(({ kind, wcId }) => kind !== 'none' && joined.includes(String(wcId)))
              .filter(({ wcId }) => !planned('links-existing').includes(String(wcId))),
          ).toEqual([])
          expect(plan.counts.customers).toEqual({
            source: store.customers.length,
            import: report.imported.customers,
            refused: 0,
            skipped: left.length,
          })
          expect(plan.counts.orders.import).toBe(report.imported.orders)

          const lines = (await readFile((await writePlan(plan, dir, 'store')).markdown, 'utf8'))
            .split('\n')
            .filter((l) => l.startsWith('- customer-email'))
          const saysLeft = lines.filter((l) => /customer is not imported.*no account/.test(l))
          expect(saysLeft.length).toBe(
            plan.collisions.filter((c) => (c.outcome as string) === 'left-alone').length,
          )
          expect(saysLeft.filter((l) => l.includes('links to the existing customer'))).toEqual([])
        } finally {
          vi.unstubAllGlobals()
          await env.close()
          await rm(dir, { recursive: true, force: true })
        }
      }),
      { numRuns: 8 },
    )
  }, 300_000)
})
