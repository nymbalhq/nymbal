import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type {
  Caller,
  ProductSnapshot,
  ProposalPage,
  ProposalTarget,
  ProposalView,
} from '@nymbalhq/types'
import { importCopyProposal } from '../../src/roles/import-copy.js'
import { adminSession, type AdminSession } from '../support/audit-http.js'
import { serveKernel, type ServedKernel } from '../support/http.js'
import { checkoutOf, createKernel, seedVariant, type Kernel } from '../support/kernel.js'
import { AGENT, contentOf, toolSurface, type ToolSurface } from '../support/mcp.js'
import { reviewer, type Reviewer } from '../support/reviews.js'

// The Inbox over HTTP: every row it is served, in either list, alone, or as the answer of a decision, says in words what
// the request does and names its record as the store holds it at that read. The same rows reach an agent through the two
// proposal tools, where a customer's details are withheld as they are everywhere else. Requests are made through the
// store's tool surface as an admin, so each waits.

interface Store {
  kernel: Kernel
  served: ServedKernel
  admin: AdminSession
  tools: ToolSurface
  caller: Caller
}

async function openStore(withhold?: readonly string[]): Promise<Store> {
  const kernel = await createKernel({
    dialect: 'sqlite',
    ...(withhold !== undefined && {
      configure: (config) => ({
        ...config,
        agents: {
          ...config.agents,
          mcp: { ...config.agents.mcp, withhold },
        } as typeof config.agents,
      }),
    }),
  })
  const served = await serveKernel(kernel)
  const admin = await adminSession(kernel, served.baseUrl)
  return {
    kernel,
    served,
    admin,
    tools: toolSurface(kernel.app),
    caller: { auth: { userId: admin.userId, roles: ['admin'] }, agent: AGENT },
  }
}

let store: Store
let namesWithheld: Store

beforeAll(async () => {
  store = await openStore()
  namesWithheld = await openStore(['email', 'phone', 'address', 'postcode', 'name'])
}, 60_000)

afterAll(async () => {
  await store?.served.stop()
  await namesWithheld?.served.stop()
})

/** A request of `tool` kept waiting; its id. */
async function propose(on: Store, tool: string, args: Record<string, unknown>): Promise<string> {
  const { structured } = contentOf(await on.tools.call(tool, args, on.caller))
  if (structured['status'] !== 'proposed' || typeof structured['id'] !== 'string') {
    throw new Error(`${tool}: ${JSON.stringify(structured)}`)
  }
  return structured['id']
}

async function send<T>(on: Store, method: string, path: string, body?: unknown): Promise<T> {
  const res = await on.admin.send<T>(method, path, body)
  if (res.status !== 200)
    throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(res.body)}`)
  return res.body.data!
}

const single = (on: Store, id: string) =>
  send<ProposalView>(on, 'GET', `/api/admin/proposals/${id}`)
const listed = async (on: Store, path = '/api/admin/proposals?status=all&limit=200') =>
  new Map((await send<ProposalPage>(on, 'GET', path)).items.map((view) => [view.id, view]))

type Named = Extract<ProposalTarget, { state: 'found' }>

/** What a view says of its request: the words and the record. */
const said = (view: ProposalView | undefined) => ({ action: view?.action, target: view?.target })

const value = (label: string, v: string | number) => ({ label, kind: 'value' as const, value: v })

function productWith(name: string, variants: number): Promise<ProductSnapshot> {
  const tag = randomUUID()
  return store.kernel.services.product.create({
    slug: `target-${tag}`,
    name,
    description: '',
    status: 'active',
    variants: Array.from({ length: variants }, (_, i) => ({
      sku: `TARGET-${i}-${tag}`,
      name: `Size ${i}`,
      priceMinor: 1000,
      stock: 5,
      lowStockThreshold: 0,
      options: [],
    })),
  })
}

const rename = (product: ProductSnapshot, name: string) =>
  send(store, 'PATCH', `/api/admin/products/${product.id}`, { name })

const productTarget = (product: ProductSnapshot, name: string, counted = true): ProposalTarget => ({
  state: 'found',
  kind: 'product',
  id: product.id,
  label: name,
  facts: [
    value('Status', 'active'),
    ...(counted ? [value('Variants', product.variants.length)] : []),
  ],
})

describe('AC-4: a customer’s details in a request’s target are withheld from an agent as in any other answer', () => {
  /** A waiting request to confirm a new customer's email, and what the two proposal tools answer of it. */
  async function askedOf(on: Store) {
    const customer: Reviewer = await reviewer(on.served.baseUrl)
    const id = await propose(on, 'admin_customers_markVerified', { id: customer.id })
    const list = await on.tools.call('admin_proposals_list', { status: 'pending' }, on.caller)
    const one = await on.tools.call('admin_proposals_get', { id }, on.caller)
    return {
      customer,
      id,
      answers: [list, one].map((result) => {
        const { structured } = contentOf(result)
        return { structured, text: `${result.content[0]!.text}\n${JSON.stringify(structured)}` }
      }),
    }
  }

  // Kills: a target that copies the address into a label, where the withholding by key does not find it.
  it('AC-4: under the default config the list and the single read hold the customer’s name and not their email, and say email is withheld; with name listed they hold neither; the admin’s own read holds all three, under their own keys and in no other string', async () => {
    for (const [on, hidesName] of [
      [store, false],
      [namesWithheld, true],
    ] as const) {
      const { customer, id, answers } = await askedOf(on)
      const { email, firstName, lastName } = customer

      for (const { text, structured } of answers) {
        expect(text).toContain(id)
        expect(text).not.toContain(email)
        expect(text.includes(lastName)).toBe(!hidesName)
        expect(text.includes(`"${firstName}"`)).toBe(!hidesName)
        expect(structured['withheld']).toEqual(hidesName ? ['email', 'name'] : ['email'])
      }

      const { target, ...rest } = await single(on, id)
      expect(target).toMatchObject({
        state: 'found',
        kind: 'customer',
        id: customer.id,
        firstName,
        lastName,
        email,
        facts: [value('Email', 'never asked')],
      })
      const { firstName: _first, lastName: _last, email: _email, ...unnamed } = target as Named
      for (const detail of [email, lastName, firstName]) {
        expect(JSON.stringify({ ...rest, target: unnamed })).not.toContain(detail)
      }
    }
  })

  // Kills: a review cut before the withholding runs, so an address or a number split at the cut reaches the agent.
  it('AC-4: a review holding an email and a phone number, one of them across character 120, reaches an agent with neither and says both are withheld; the admin’s own read holds the whole review', async () => {
    const product = await productWith('Ceramic Mug', 1)
    const email = 'jane.doe.smith@example.com'
    const phone = '+44 7700 900123'
    const bodies = [
      `${'x '.repeat(50)}${email} or ring ${phone} any day.`,
      `${'x '.repeat(55)}${phone} or write to ${email} any day.`,
    ]
    for (const body of bodies) {
      const who = await reviewer(store.served.baseUrl)
      const submitted = await who.submit({
        productId: product.id,
        rating: 2,
        title: 'Ask me',
        body,
      })
      const review = submitted.body.data!.review
      const id = await propose(store, 'admin_reviews_moderate', {
        id: review.id,
        status: 'approved',
      })

      const list = await store.tools.call(
        'admin_proposals_list',
        { status: 'pending' },
        store.caller,
      )
      const one = await store.tools.call('admin_proposals_get', { id }, store.caller)
      for (const result of [list, one]) {
        const { structured } = contentOf(result)
        const text = `${result.content[0]!.text}\n${JSON.stringify(structured)}`
        expect(text).toContain(id)
        expect(text).not.toContain('jane.doe')
        expect(text).not.toContain('7700')
        expect(structured['withheld']).toEqual(expect.arrayContaining(['email', 'phone']))
      }
      expect((await single(store, id)).target).toMatchObject({
        state: 'found',
        facts: expect.arrayContaining([value('Review', body)]),
      })
    }
  })
})

describe('AC-5: every row names its record as the store is at that read', () => {
  // Kills: a list with ids where the single read has names, a kind of record left out of one of the reads.
  it('AC-5: a waiting request of each kind of record is served in its list with the words and the record the store holds, and read alone it is the same; preview holds changes and currency only, with the values now beside those proposed', async () => {
    const { kernel, admin } = store
    const product = await productWith('Ceramic Mug', 3)
    const variant = product.variants[1]!
    const category = await kernel.services.category.create({
      slug: `c-${randomUUID()}`,
      name: 'Cups',
    })
    const order = await checkoutOf(kernel, await seedVariant(kernel, 5, { priceMinor: 8400 }), 1)
    const { data: placed } = (
      await admin.send<{ totalMinor: number; currency: string }>(
        'GET',
        `/api/admin/orders/${order.orderNumber}`,
      )
    ).body
    const who = await reviewer(store.served.baseUrl)
    const submitted = await who.submit({
      productId: product.id,
      rating: 4,
      title: 'Holds its heat',
      body: 'A good mug. '.repeat(20).trim(),
    })
    const review = submitted.body.data!.review

    const asked: Array<[string, Record<string, unknown>, string, ProposalTarget]> = [
      [
        'admin_products_delete',
        { id: product.id },
        'Delete product and its variants',
        productTarget(product, 'Ceramic Mug'),
      ],
      [
        'admin_orders_markPaid',
        { id: order.orderId },
        "Record payment of the order's total",
        {
          state: 'found',
          kind: 'order',
          id: order.orderId,
          label: `#${order.orderNumber}`,
          facts: [
            value('Status', 'pending'),
            value('Payment', 'unpaid'),
            { label: 'Total', kind: 'money', value: placed!.totalMinor },
          ],
          currency: placed!.currency,
        },
      ],
      [
        'admin_reviews_moderate',
        { id: review.id, status: 'rejected' },
        'Reject review',
        {
          state: 'found',
          kind: 'review',
          id: review.id,
          label: '4 of 5: Holds its heat',
          facts: [
            value('Product', 'Ceramic Mug'),
            value('Status', review.moderationStatus),
            value('Review', review.body),
          ],
        },
      ],
      [
        'admin_inventory_adjust',
        { variantId: variant.id, delta: -2, reason: 'manual' },
        'Adjust stock',
        {
          state: 'found',
          kind: 'variant',
          id: variant.id,
          label: `Ceramic Mug, ${variant.name} (${variant.sku})`,
          facts: [],
        },
      ],
      [
        'admin_categories_update',
        { id: category.id, name: 'Mugs' },
        'Update category',
        { state: 'found', kind: 'category', id: category.id, label: 'Cups', facts: [] },
      ],
      [
        'admin_products_create',
        { slug: 'new-jug', name: 'New Jug', variants: [] },
        'Create product',
        {
          state: 'new',
          kind: 'product',
          label: 'New Jug',
          facts: [value('Slug', 'new-jug'), value('Variants', 0)],
        },
      ],
    ]
    const ids: string[] = []
    for (const [tool, args] of asked) ids.push(await propose(store, tool, args))
    const copy = await kernel.services.proposals.propose(
      importCopyProposal(
        product,
        { description: 'Written.', shortDescription: '', seoTitle: '', seoDescription: '' },
        'import:targets',
      ),
    )

    const rows = await listed(store)
    for (const [i, [tool, , action, target]] of asked.entries()) {
      expect(said(rows.get(ids[i]!)), `${tool}, listed`).toMatchObject({ action, target })
      expect(said(await single(store, ids[i]!)), `${tool}, alone`).toEqual(said(rows.get(ids[i]!)))
    }
    const copies = await listed(store, '/api/admin/import-copy?status=pending')
    expect(said(copies.get(copy.id))).toMatchObject({
      action: 'Update product',
      target: productTarget(product, 'Ceramic Mug', false),
    })

    const { preview } = await single(store, ids[3]!)
    expect(preview).toEqual({
      changes: [
        { label: 'Stock', kind: 'value', current: variant.stock, proposed: variant.stock - 2 },
      ],
      currency: kernel.config.store.currency,
    })
  }, 60_000)

  // Kills: a name kept on the row when the agent asked, or read once and kept for the next read.
  it('AC-5: a product renamed between two reads has its new name in the second, in each list and alone', async () => {
    const product = await productWith('Old Name', 1)
    const id = await propose(store, 'admin_products_archive', { id: product.id })
    const copy = await store.kernel.services.proposals.propose(
      importCopyProposal(
        product,
        { description: 'Written.', shortDescription: '', seoTitle: '', seoDescription: '' },
        'import:renamed',
      ),
    )
    const names = async () =>
      [
        (await listed(store)).get(id),
        await single(store, id),
        (await listed(store, '/api/admin/import-copy')).get(copy.id),
        await single(store, copy.id),
      ].map((view) => (view?.target?.state === 'found' ? view.target.label : view?.target))

    const before = await names()
    await rename(product, 'New Name')
    const after = await names()

    expect(before).toEqual(before.map(() => 'Old Name'))
    expect(after).toEqual(before.map(() => 'New Name'))
  })

  // Kills: an answer to a decision that drops what the row was about, a deleted product still named as if it were there.
  it('AC-5: the answers of approve and reject say what the row says; once a delete is approved its own answer, the list and the single read say the product is gone, and so does another request that named it', async () => {
    const [doomed, spared] = [
      await productWith('Doomed Mug', 2),
      await productWith('Spared Mug', 2),
    ]
    const remove = await propose(store, 'admin_products_delete', { id: doomed.id })
    const alsoDoomed = await propose(store, 'admin_products_publish', { id: doomed.id })
    const refused = await propose(store, 'admin_products_delete', { id: spared.id })

    const rejected = await send<ProposalView>(
      store,
      'POST',
      `/api/admin/proposals/${refused}/reject`,
      {},
    )
    const approved = await send<ProposalView>(
      store,
      'POST',
      `/api/admin/proposals/${remove}/approve`,
    )
    const rows = await listed(store)

    const action = 'Delete product and its variants'
    const gone = { state: 'gone', kind: 'product', id: doomed.id }
    expect([rejected.status, approved.status]).toEqual(['rejected', 'applied'])
    expect(said(rejected)).toMatchObject({ action, target: productTarget(spared, 'Spared Mug') })
    expect(said(approved)).toEqual({ action, target: gone })
    expect(said(rows.get(remove))).toEqual(said(approved))
    expect(said(await single(store, remove))).toEqual(said(approved))
    expect(rows.get(alsoDoomed)?.target).toEqual(gone)
    expect(said(rows.get(refused))).toEqual(said(rejected))
  })

  // Kills: one row an older release left, of a command since removed, that answers 500 for its whole page.
  it('AC-5: a row of a command the store no longer has is listed with no action and no target, beside a row that has both', async () => {
    const product = await productWith('Beside It', 1)
    const known = await propose(store, 'admin_products_publish', { id: product.id })
    const { id } = await store.kernel.services.proposals.propose({
      tool: 'admin_products_retire',
      command: 'product.retire',
      args: { id: product.id },
      caller: store.caller,
      correlationId: randomUUID(),
      at: new Date().toISOString(),
    })

    const rows = await listed(store)

    expect(rows.get(id)?.command).toBe('product.retire')
    expect(said(rows.get(id))).toEqual({ action: undefined, target: undefined })
    expect(said(rows.get(known))).toMatchObject({
      action: 'Publish product',
      target: productTarget(product, 'Beside It', false),
    })
  })
})
