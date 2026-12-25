import { randomUUID } from 'node:crypto'
import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ProductSnapshot, ProposalPage, ProposalView } from '@nymbalhq/types'
import {
  importCopyKeyOf,
  importCopyProposal,
  IMPORT_AGENT,
  IMPORT_PROPOSER,
} from '../../../src/roles/import-copy.js'
import type { Proposal } from '../../../src/mcp/proposals.js'
import { CALLER as CONTENT_CALLER } from '../../../src/roles/content.js'
import {
  adminSession,
  customerSession,
  auditRows,
  type AdminSession,
  type Answer,
} from '../audit.js'
import { serveKernel, type ServedKernel } from '../http.js'
import { checkoutOf, createKernel, seedVariant, type Kernel } from '../kernel.js'
import { adminAccount, contentOf, toolSurface, type Account } from '../mcp.js'
import { storedMoney, storedRefunds } from '../money.js'
import { openRaw, writeRaw, type RawReader } from '../raw.js'
import type { FreshDatabase } from './proposals.js'

// Copy a model wrote during an import, as the server keeps it for a person: a `role:import` proposal per product, which
// one approval in many applies only while the product still has the text the copy was written to replace, in a list of
// its own beside every other proposal. A kernel served over HTTP on a database of its own, read back on a second
// connection; the rows are made as the import makes them, through the proposal service.

type Dialect = Kernel['dialect']

const FIELDS = ['description', 'shortDescription', 'seoTitle', 'seoDescription'] as const
type Copy = Record<(typeof FIELDS)[number], string>

interface Store {
  kernel: Kernel
  served: ServedKernel
  raw: RawReader
  admin: AdminSession
  agent: Account
  close(): Promise<void>
}

async function openStore(dialect: Dialect, fresh: FreshDatabase, label: string): Promise<Store> {
  const db = await fresh(label)
  const kernel = await createKernel(
    dialect === 'sqlite'
      ? { dialect: 'sqlite', sqlitePath: db.target }
      : { dialect: 'postgres', postgresUrl: db.target },
  )
  const served = await serveKernel(kernel)
  const raw = openRaw(dialect, db.target)
  return {
    kernel,
    served,
    raw,
    admin: await adminSession(kernel, served.baseUrl),
    agent: await adminAccount(kernel, served.baseUrl),
    async close() {
      await raw.close()
      try {
        await served.stop()
      } finally {
        await db.drop()
      }
    },
  }
}

/** A product as an import leaves it: thin text, one priced variant, a category. */
async function imported(store: Store): Promise<ProductSnapshot> {
  const tag = randomUUID()
  const { product, category } = store.kernel.services
  const home = await category.create({ slug: `c-${tag}`, name: 'Homeware' })
  return product.create({
    slug: `lamp-${tag}`,
    name: 'Desk Lamp',
    description: 'A plain lamp for the desk.',
    shortDescription: 'A plain lamp.',
    seoTitle: 'Desk Lamp',
    seoDescription: '',
    status: 'active',
    categoryIds: [home.id],
    metadata: { woocommerce: { id: 41, meta: { batch: 'x' } } },
    variants: [
      {
        sku: `LAMP-${tag}`,
        name: 'Default',
        priceMinor: 2500,
        stock: 5,
        lowStockThreshold: 0,
        options: [],
      },
    ],
  })
}

const copyFor = (tag: string): Copy => ({
  description: `Written copy ${tag}: a plain lamp for any room.`,
  shortDescription: `Written short ${tag}.`,
  seoTitle: `Desk Lamp ${tag}`,
  seoDescription: `Desk Lamp ${tag}, a plain lamp for any desk or shelf in the house, easy to move about.`,
})

const textsOf = (p: ProductSnapshot): Copy => ({
  description: p.description,
  shortDescription: p.shortDescription,
  seoTitle: p.seoTitle,
  seoDescription: p.seoDescription,
})

const approve = (store: Store, id: string, body?: { unchanged?: boolean }) =>
  store.admin.send<ProposalView>('POST', `/api/admin/proposals/${id}/approve`, body)

const codeOf = (answer: Answer<unknown>) => answer.body.error?.code

async function statusOf(raw: RawReader, id: string): Promise<string> {
  return (await raw.one<{ status: string }>('SELECT status FROM proposals WHERE id = ?', [id]))
    .status
}

/** What a product holds besides when it was last written. */
const held = ({ updatedAt: _at, ...rest }: ProductSnapshot) => ({
  ...rest,
  variants: rest.variants.map(({ updatedAt: _vAt, ...v }) => v),
})

// ── What may happen to the product while its copy waits ─────────────────────────────────────────────────────────────

const OTHER = ['price', 'stock', 'status', 'category', 'image', 'metadata'] as const
const TEXTS = ['name', ...FIELDS] as const
type Edit = (typeof OTHER)[number] | (typeof TEXTS)[number]

async function edit(store: Store, p: ProductSnapshot, what: Edit): Promise<void> {
  const { product, inventory } = store.kernel.services
  switch (what) {
    case 'price':
      await product.update(p.id, { variants: [{ id: p.variants[0]!.id, priceMinor: 3100 }] })
      return
    case 'stock':
      await inventory.adjustStock(p.variants[0]!.id, 4, 'manual', 'admin-acceptance')
      return
    case 'status':
      await product.update(p.id, { status: 'draft' })
      return
    case 'category':
      await product.update(p.id, { categoryIds: [] })
      return
    case 'image':
      await product.update(p.id, {
        media: [{ url: '/lamp.jpg', altText: 'the lamp', position: 0 }],
      })
      return
    case 'metadata':
      await product.update(p.id, { metadata: { ...p.metadata, note: 'kept by the merchant' } })
      return
    default:
      await product.update(p.id, { [what]: `${p[what]} edited by the merchant` })
  }
}

export function importCopyApprovalSuite(
  dialect: Dialect,
  fresh: FreshDatabase,
  numRuns: number,
): void {
  describe(`approving import copy with "unchanged" (${dialect})`, () => {
    let store: Store

    beforeAll(async () => {
      store = await openStore(dialect, fresh, 'approval')
    }, 60_000)

    afterAll(async () => {
      await store?.close()
    })

    it('AC-9: property: whatever changed of the product but its name and four texts, the copy is applied over exactly those four fields, with one proposal.approve and one product.update entry by the admin; with any of the five changed it answers 409 proposal.text_changed, the row waits and the product is as edited, and an approval without unchanged then applies it', async () => {
      const seen = { applied: 0, refused: 0 }
      await fc.assert(
        fc.asyncProperty(
          fc.subarray([...OTHER]),
          fc.oneof(fc.constant([]), fc.subarray([...TEXTS], { minLength: 1, maxLength: 2 })),
          async (others, texts) => {
            const { kernel, raw, admin } = store
            const product = await imported(store)
            const copy = copyFor(randomUUID().slice(0, 8))
            const row = await kernel.services.proposals.propose(
              importCopyProposal(product, copy, randomUUID()),
            )
            for (const what of [...others, ...texts]) await edit(store, product, what)
            const before = await kernel.services.product.getById(product.id)
            const label = JSON.stringify({ others, texts })

            const first = await approve(store, row.id, { unchanged: true })

            if (texts.length > 0) {
              expect([first.status, codeOf(first)], label).toEqual([409, 'proposal.text_changed'])
              expect(await statusOf(raw, row.id), label).toBe('pending')
              expect(await kernel.services.product.getById(product.id), label).toEqual(before)

              const looked = await approve(store, row.id)
              expect([looked.status, looked.body.data?.status], label).toEqual([200, 'applied'])
            } else {
              expect([first.status, first.body.data?.status], label).toEqual([200, 'applied'])
            }

            const after = await kernel.services.product.getById(product.id)
            expect(held(after), label).toEqual({ ...held(before), ...copy })
            const entries = (await auditRows(raw, 'actor_id = ?', [admin.userId])).filter(
              (e) =>
                e.outcome === 'applied' &&
                e.subjects.some((s) => s.id === row.id || s.id === product.id),
            )
            expect(entries.map((e) => e.command).sort(), label).toEqual([
              'product.update',
              'proposal.approve',
            ])
            seen[texts.length > 0 ? 'refused' : 'applied'] += 1
          },
        ),
        {
          numRuns,
          examples: [
            [[...OTHER], []],
            [[], ['name']],
            [['price'], ['seoDescription']],
          ],
        },
      )
      expect(Math.min(seen.applied, seen.refused)).toBeGreaterThanOrEqual(1)
    }, 180_000)

    it('AC-9: with unchanged, the copy of a deleted product settles failed, with the refusal its update was answered, and the next row is applied all the same', async () => {
      const { kernel, raw } = store
      const gone = await imported(store)
      const kept = await imported(store)
      const propose = (p: ProductSnapshot) =>
        kernel.services.proposals.propose(importCopyProposal(p, copyFor('d'), randomUUID()))
      const [goneRow, keptRow] = [await propose(gone), await propose(kept)]
      await kernel.services.product.delete(gone.id)

      const answers = [
        await approve(store, goneRow.id, { unchanged: true }),
        await approve(store, keptRow.id, { unchanged: true }),
      ]

      expect(answers.map((a) => [a.status, a.body.data?.status])).toEqual([
        [200, 'failed'],
        [200, 'applied'],
      ])
      expect(answers[0]!.body.data?.outcome?.status).toBe(404)
      expect([await statusOf(raw, goneRow.id), await statusOf(raw, keptRow.id)]).toEqual([
        'failed',
        'applied',
      ])
      expect(textsOf(await kernel.services.product.getById(kept.id))).toEqual(copyFor('d'))
    })

    // Defect: a rolled-back import leaves its copy waiting for a product that is gone, or takes back copy a person has
    // already approved.
    it('AC-6: withdraw rejects copy that waits, by the rollback and with its reason, and writes no product; copy already approved stays as it is, and an unknown id is refused', async () => {
      const { kernel, admin } = store
      const { proposals, product } = kernel.services
      const [waiting, approved] = [await imported(store), await imported(store)]
      const propose = (p: ProductSnapshot) =>
        proposals.propose(importCopyProposal(p, copyFor('w'), randomUUID()))
      const [waitingRow, approvedRow] = [await propose(waiting), await propose(approved)]
      await approve(store, approvedRow.id)
      const reason = 'the import was rolled back'

      const taken = [
        await proposals.withdraw(waitingRow.id, reason),
        await proposals.withdraw(waitingRow.id, reason),
        await proposals.withdraw(approvedRow.id, reason),
      ]

      expect(taken).toEqual([true, false, false])
      const read = async (id: string) =>
        (await admin.send<ProposalView>('GET', `/api/admin/proposals/${id}`)).body.data
      expect(await read(waitingRow.id)).toMatchObject({
        status: 'rejected',
        decision: { by: { kind: 'policy', rule: 'import.rollback' }, reason },
      })
      expect((await read(approvedRow.id))?.status).toBe('applied')
      expect(textsOf(await product.getById(waiting.id))).toEqual(textsOf(waiting))
      expect(textsOf(await product.getById(approved.id))).toEqual(copyFor('w'))
      await expect(proposals.withdraw(randomUUID(), reason)).rejects.toMatchObject({
        code: 'proposal.not_found',
      })
    })
  })
}

// ── The two lists ───────────────────────────────────────────────────────────────────────────────────────────────────

type Kind = 'import' | 'agent' | 'shopper'
type ListStatus = 'pending' | 'decided' | 'all'

interface Drawn {
  kind: Kind
  rejected: boolean
  /** Minutes after the first, few enough that rows share a creation time. */
  minute: number
}

const drawnRow: fc.Arbitrary<Drawn> = fc.record({
  kind: fc.constantFrom<Kind>('import', 'agent', 'shopper'),
  rejected: fc.boolean(),
  minute: fc.integer({ min: 0, max: 3 }),
})

const FIRST = Date.UTC(2026, 0, 1)
const atMinute = (n: number) => new Date(FIRST + n * 60_000).toISOString()

function snapshot(n: number): ProductSnapshot {
  return {
    id: randomUUID(),
    slug: `listed-${n}`,
    name: `Listed ${n}`,
    description: '',
    shortDescription: '',
    seoTitle: '',
    seoDescription: '',
  } as ProductSnapshot
}

function rowFor(kind: Kind, n: number, at: string, agentId: string): Proposal {
  if (kind === 'import') {
    return { ...importCopyProposal(snapshot(n), copyFor(String(n)), randomUUID()), at }
  }
  return {
    tool: kind === 'agent' ? 'admin_products_update' : 'checkout_begin',
    command: kind === 'agent' ? 'product.update' : 'checkout.place',
    args: { id: randomUUID() },
    caller: {
      ...(kind === 'agent' && { auth: { userId: agentId } }),
      agent: { name: 'acceptance-agent' },
    },
    correlationId: randomUUID(),
    at,
  }
}

type Page = ProposalPage & { importCopy?: number }

/** Every page of a list at `limit`, following its cursor. */
async function pagesOf(store: Store, path: string, status: ListStatus, limit: number) {
  const pages: Page[] = []
  let cursor: string | null = null
  do {
    const query = new URLSearchParams({
      status,
      limit: String(limit),
      ...(cursor !== null && { cursor }),
    })
    const answer: Answer<Page> = await store.admin.send<Page>('GET', `${path}?${query}`)
    if (answer.status !== 200) throw new Error(`GET ${path}: ${answer.status}`)
    pages.push(answer.body.data!)
    cursor = answer.body.data!.nextCursor
  } while (cursor !== null && pages.length < 100)
  return pages
}

export function importCopyListsSuite(
  dialect: Dialect,
  fresh: FreshDatabase,
  numRuns: number,
): void {
  describe(`import copy in a list of its own (${dialect})`, () => {
    let store: Store

    beforeAll(async () => {
      store = await openStore(dialect, fresh, 'lists')
    }, 60_000)

    afterAll(async () => {
      await store?.close()
    })

    it('AC-11: property: for any mix of import, agent and shopper rows, waiting or decided, at any page size, GET /api/admin/import-copy holds each import row once and GET /api/admin/proposals each other row once, newest first; the first’s pending and the second’s importCopy count the import rows waiting, the second’s pending every row waiting', async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.array(drawnRow, { maxLength: 9 }),
          fc.constantFrom<ListStatus>('pending', 'decided', 'all'),
          fc.integer({ min: 1, max: 4 }),
          async (drawn, status, limit) => {
            const { kernel, admin, agent } = store
            await writeRaw(kernel, 'DELETE FROM proposals')
            const rows: Array<Drawn & { id: string }> = []
            for (const [n, d] of drawn.entries()) {
              const at = atMinute(d.minute)
              const view = await kernel.services.proposals.propose(
                rowFor(d.kind, n, at, agent.userId),
              )
              if (d.rejected) {
                await kernel.services.proposals.reject(view.id, {
                  userId: admin.userId,
                  roles: ['admin'],
                })
              }
              rows.push({ ...d, id: view.id })
            }
            const listed = (of: (r: Drawn) => boolean) =>
              rows
                .filter(of)
                .filter((r) => status === 'all' || r.rejected === (status === 'decided'))
                .sort((a, b) => b.minute - a.minute || (a.id < b.id ? 1 : -1))
                .map((r) => r.id)
            const waiting = rows.filter((r) => !r.rejected)
            const copyWaiting = waiting.filter((r) => r.kind === 'import').length

            const copies = await pagesOf(store, '/api/admin/import-copy', status, limit)
            const others = await pagesOf(store, '/api/admin/proposals', status, limit)

            const label = JSON.stringify({ drawn, status, limit })
            const ids = (pages: Page[]) => pages.flatMap((p) => p.items.map((i) => i.id))
            expect(ids(copies), label).toEqual(listed((r) => r.kind === 'import'))
            expect(ids(others), label).toEqual(listed((r) => r.kind !== 'import'))
            expect(
              copies.map((p) => p.pending),
              label,
            ).toEqual(copies.map(() => copyWaiting))
            expect(
              others.map((p) => [p.pending, p.importCopy ?? 0]),
              label,
            ).toEqual(others.map(() => [waiting.length, copyWaiting]))
          },
        ),
        {
          numRuns,
          examples: [
            [
              [
                { kind: 'shopper', rejected: false, minute: 0 },
                { kind: 'import', rejected: false, minute: 0 },
                { kind: 'agent', rejected: true, minute: 1 },
                { kind: 'import', rejected: true, minute: 1 },
              ],
              'all',
              1,
            ],
          ],
        },
      )
    }, 180_000)
  })
}

// ── Who may use them ────────────────────────────────────────────────────────────────────────────────────────────────

export function importCopyGuardsSuite(fresh: FreshDatabase): void {
  describe('import copy and every other proposal', () => {
    let store: Store

    beforeAll(async () => {
      store = await openStore('sqlite', fresh, 'guards')
    }, 60_000)

    afterAll(async () => {
      await store?.close()
    })

    it('AC-10: approve with unchanged on an agent’s refund, on a product update by an agent that calls itself nymbal-import under the import’s own key, and on a content role row answers 400 validation.failed, runs nothing and leaves each pending', async () => {
      const { kernel, raw, agent } = store
      const product = await imported(store)
      const order = await checkoutOf(
        kernel,
        await seedVariant(kernel, 10),
        1,
        `paid-${randomUUID()}@import-copy.test`,
      )
      const money = await storedMoney(raw, order.orderId)
      const like = importCopyProposal(product, copyFor('i'), randomUUID())
      const rows: Array<[string, Proposal]> = [
        [
          'a refund',
          {
            ...like,
            tool: 'admin_orders_refund',
            command: 'order.refund',
            args: { id: order.orderId, amountMinor: 100, reason: 'asked by the agent' },
            caller: agent.caller,
          },
        ],
        [
          'an agent that calls itself the import',
          { ...like, caller: { auth: { userId: agent.userId }, agent: { name: IMPORT_AGENT } } },
        ],
        ['a content role row', { ...like, caller: CONTENT_CALLER }],
      ]
      expect(like.caller.auth?.userId).toBe(IMPORT_PROPOSER)
      expect(like.idempotencyKey).toBe(importCopyKeyOf(product))

      for (const [name, proposal] of rows) {
        const row = await kernel.services.proposals.propose(proposal)

        const answer = await approve(store, row.id, { unchanged: true })

        expect([answer.status, codeOf(answer)], name).toEqual([400, 'validation.failed'])
        expect(await statusOf(raw, row.id), name).toBe('pending')
      }
      expect(await kernel.services.product.getById(product.id)).toEqual(product)
      expect(await storedMoney(raw, order.orderId)).toEqual(money)
      expect(await storedRefunds(raw, order.orderId)).toEqual([])
    })

    it('AC-11: GET /api/admin/import-copy answers a customer 403 and a caller with no bearer 401, and an admin the row neither was shown', async () => {
      const { kernel, served, admin } = store
      const product = await imported(store)
      const row = await kernel.services.proposals.propose(
        importCopyProposal(product, copyFor('w'), randomUUID()),
      )
      const customer = await customerSession(served.baseUrl)

      const refused = await customer.send('GET', '/api/admin/import-copy')
      const unsigned = await fetch(`${served.baseUrl}/api/admin/import-copy`)
      const allowed = await admin.send<Page>('GET', '/api/admin/import-copy?status=pending')

      expect([refused.status, unsigned.status, allowed.status]).toEqual([403, 401, 200])
      expect(refused.body.data).toBe(undefined)
      expect(JSON.stringify(await unsigned.json())).not.toContain(row.id)
      expect(allowed.body.data!.items.map((i) => i.id)).toContain(row.id)
    })

    it('AC-11: with 50 import rows newer than one refund, admin_proposals_list answers the refund and no import row, with 51 waiting', async () => {
      const { kernel, agent } = store
      await writeRaw(kernel, 'DELETE FROM proposals')
      const refund = await kernel.services.proposals.propose({
        tool: 'admin_orders_refund',
        command: 'order.refund',
        args: { id: randomUUID(), amountMinor: 100 },
        caller: agent.caller,
        correlationId: randomUUID(),
        at: atMinute(0),
      })
      for (let n = 0; n < 50; n += 1) {
        await kernel.services.proposals.propose(rowFor('import', n, atMinute(1), agent.userId))
      }

      const answer = contentOf(
        await toolSurface(kernel.app).call(
          'admin_proposals_list',
          { status: 'pending' },
          agent.caller,
        ),
      ).structured as unknown as Page

      expect(answer.items.map((i) => i.id)).toEqual([refund.id])
      expect([answer.pending, answer.importCopy]).toEqual([51, 50])
    })
  })
}
