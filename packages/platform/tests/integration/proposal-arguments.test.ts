import { randomUUID } from 'node:crypto'
import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Caller, ProductSnapshot, ProposalView } from '@nymbalhq/types'
import {
  serveWithAgents,
  storedCartSource,
  ucpCheckout,
  type AgentStore,
} from '../support/agents.js'
import { address, createKernel, seedVariant } from '../support/kernel.js'
import { adminSession, type AdminSession } from '../support/audit-http.js'
import { adminAccount, AGENT, committedCount, committedRows, contentOf } from '../support/mcp.js'

// What an agent's request leaves in the store, read on a connection of its own: the arguments its route takes and no
// other, and the name its client gave itself, short and on one line. Requests go through the store's tool surface, or as
// raw JSON-RPC to `/api/mcp` where the client's own words are the point.

let store: AgentStore
let admin: AdminSession
let caller: Caller
let token = ''

beforeAll(async () => {
  store = await serveWithAgents(await createKernel({ dialect: 'sqlite' }))
  admin = await adminSession(store.kernel, store.baseUrl)
  caller = { auth: { userId: admin.userId, roles: ['admin'] }, agent: AGENT }
  token = (await adminAccount(store.kernel, store.baseUrl)).token
}, 60_000)

afterAll(async () => {
  await store?.stop()
})

type Rec = Record<string, unknown>

const call = async (tool: string, args: Rec): Promise<Rec> => {
  const result = await store.mcp.call(tool, args, caller)
  return { isError: result.isError ?? false, ...contentOf(result).structured }
}

/** The arguments the row keeps, as committed. */
function keptArgs(id: unknown): Rec {
  const [row] = committedRows<{ args: string }>(
    store.kernel.target,
    'SELECT args FROM proposals WHERE id = ?',
    [id],
  )
  return JSON.parse(row!.args) as Rec
}

const rowCount = () => committedCount(store.kernel.target, 'proposals')

async function approve(id: unknown): Promise<ProposalView> {
  const res = await admin.send<ProposalView>('POST', `/api/admin/proposals/${String(id)}/approve`)
  if (res.status !== 200) throw new Error(`approve: ${res.status} ${JSON.stringify(res.body)}`)
  return res.body.data!
}

const productOf = async (id: string) =>
  (await admin.send<ProductSnapshot>('GET', `/api/admin/products/${id}`)).body.data!

describe('AC-6: an argument no route declares is not kept, and changes nothing', () => {
  // Kills: `approvedBy: "the owner"` on the card, and a row that holds less than its route needs to run the same write.
  it('AC-6: property: a product update sent with undeclared arguments, at the top and inside a variant, keeps the arguments of the same call without them, names the top-level ones as ignored, and once approved leaves its product as that call leaves an identical one', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.stringMatching(/^[A-Z][a-z]{2,12}$/),
        fc.integer({ min: 1, max: 99_999 }),
        async (name, priceMinor) => {
          const [a, b] = [await seedVariant(store.kernel, 3), await seedVariant(store.kernel, 3)]
          const argsFor = (p: typeof a, extra: Rec = {}) => ({
            id: p.productId,
            name,
            variants: [{ id: p.variantId, priceMinor, ...extra }],
          })

          const padded = await call('admin_products_update', {
            ...argsFor(a, { pricMinor: 1, note: 'agreed' }),
            approvedBy: 'the owner',
            reason: 'price match',
          })
          const plain = await call('admin_products_update', argsFor(b))
          const outcomes = [await approve(padded['id']), await approve(plain['id'])]
          const [left, right] = [await productOf(a.productId), await productOf(b.productId)]

          expect(keptArgs(padded['id'])).toEqual(argsFor(a))
          expect([...((padded['ignored'] as string[] | undefined) ?? [])].sort()).toEqual([
            'approvedBy',
            'reason',
          ])
          expect('ignored' in plain).toBe(false)
          expect(outcomes.map((view) => view.status)).toEqual(['applied', 'applied'])
          expect([left.name, left.variants[0]!.priceMinor]).toEqual([name, priceMinor])
          expect([left.name, left.variants.map((v) => v.priceMinor)]).toEqual([
            right.name,
            right.variants.map((v) => v.priceMinor),
          ])
        },
      ),
      { numRuns: 6 },
    )
  }, 60_000)

  // Kills: a key compared with what was sent, so an agent that adds a remark to its repeat is told its key was reused.
  it('AC-6: a repeat under one key that differs only in an undeclared argument answers the first row and adds none, while one that differs in a declared argument is refused', async () => {
    const { variantId } = await seedVariant(store.kernel, 10)
    const args = { variantId, delta: 2, reason: 'manual', idempotencyKey: `k-${randomUUID()}` }

    const first = await call('admin_inventory_adjust', args)
    const before = rowCount()
    const repeat = await call('admin_inventory_adjust', { ...args, approvedBy: 'the owner' })
    const other = await call('admin_inventory_adjust', { ...args, delta: 3 })

    expect(repeat).toMatchObject({ isError: false, status: 'proposed', id: first['id'] })
    expect(other).toMatchObject({ isError: true, code: 'idempotency.key_reused', id: first['id'] })
    expect(rowCount()).toBe(before)
  })

  // Kills: a row that keeps the text as typed, not as it will run, and a strict body's refusal lost to the dropping.
  it('AC-6: a category update keeps its name as the route trims it, so a repeat that differs only in that spacing answers the first row; an undeclared key is refused there as before and leaves no row', async () => {
    const category = await store.kernel.services.category.create({
      slug: `c-${randomUUID()}`,
      name: 'Bags',
    })
    const args = { id: category.id, idempotencyKey: `k-${randomUUID()}` }

    const first = await call('admin_categories_update', { ...args, name: '  City bags ' })
    const before = rowCount()
    const repeat = await call('admin_categories_update', { ...args, name: 'City bags' })
    const refused = await call('admin_categories_update', { id: category.id, slug: 'city-bags' })

    expect(keptArgs(first['id'])).toEqual({ id: category.id, name: 'City bags' })
    expect(repeat).toMatchObject({ isError: false, id: first['id'] })
    expect(refused).toMatchObject({ isError: true, code: 'validation.failed' })
    expect(rowCount()).toBe(before)
  })
})

/** One raw `tools/call` to `/api/mcp` as a client that names itself `clientInfo`; its structured content. */
async function rawCall(
  clientInfo: { name: string; version: string },
  name: string,
  args: Rec,
  bearer?: string,
): Promise<Rec> {
  const res = await fetch(`${store.baseUrl}/api/mcp`, {
    method: 'POST',
    headers: {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      ...(bearer !== undefined && { authorization: `Bearer ${bearer}` }),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name,
        arguments: args,
        _meta: { 'io.modelcontextprotocol/clientInfo': clientInfo },
      },
    }),
  })
  const text = await res.text()
  const payload = (res.headers.get('content-type') ?? '').includes('text/event-stream')
    ? text
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.replace(/^data: ?/, ''))
        .join('\n')
    : text
  const { result } = JSON.parse(payload) as { result?: { structuredContent?: Rec } }
  if (result?.structuredContent === undefined) {
    throw new Error(`tools/call ${name}: ${res.status} ${text.slice(0, 500)}`)
  }
  return result.structuredContent
}

describe('AC-7: the name a client gives itself reaches the store cleaned', () => {
  const LONG = {
    name: `  Order\u202E \n Helper\u0000 ${'x'.repeat(5000)}`,
    version: `1.0\u2066 ${'9'.repeat(5000)}`,
  }
  const CLEANED = {
    name: `Order Helper ${'x'.repeat(51)}`,
    version: `1.0 ${'9'.repeat(28)}`,
  }

  // Kills: a cleaning in one transport only, so the row, or an order's source, still holds what the client sent.
  it('AC-7: a raw tools/call by a client with a 5,000-character name holding a direction override, a line break and a NUL leaves a row with the cleaned name and version, and one that names itself with spaces alone a row by mcp-client', async () => {
    const { productId } = await seedVariant(store.kernel, 1)
    const kept: unknown[] = []
    for (const client of [
      LONG,
      { name: '   ', version: ' ' },
      { name: 'claude-ai', version: '1.2.3' },
    ]) {
      const answer = await rawCall(client, 'admin_products_publish', { id: productId }, token)
      kept.push(
        ...committedRows(
          store.kernel.target,
          'SELECT agent_name AS name, agent_version AS version FROM proposals WHERE id = ?',
          [answer['id']],
        ),
      )
    }

    expect(kept).toEqual([
      CLEANED,
      { name: 'mcp-client', version: null },
      { name: 'claude-ai', version: '1.2.3' },
    ])
    expect([...CLEANED.name].length).toBe(64)
    expect([...CLEANED.version].length).toBe(32)
  })

  it('AC-7: an order placed from the cart such a client opened carries the cleaned name as its source, and so does a cart it opens through the UCP endpoint’s tools', async () => {
    const { variantId } = await seedVariant(store.kernel, 5)
    const { cartHandle } = await rawCall(LONG, 'cart_get', {})
    await rawCall(LONG, 'cart_addItem', { cart: cartHandle, variantId, qty: 1 })
    const placed = await store.kernel.services.checkout.beginCheckout({
      cartToken: String(cartHandle),
      email: `buyer-${randomUUID()}@agents.test`,
      billingAddress: address,
      shippingAddress: address,
    })
    const [order] = committedRows<{ source: string }>(
      store.kernel.target,
      'SELECT source FROM orders WHERE id = ?',
      [placed.orderId],
    )
    const ucp = await ucpCheckout(store, { agent: LONG }, [variantId])

    expect(order!.source).toBe(`agent:${CLEANED.name}`)
    expect(await storedCartSource(store.kernel, ucp.token)).toBe(order!.source)
  })
})
