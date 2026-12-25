import { randomUUID } from 'node:crypto'
import fc from 'fast-check'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { WRITE_RULE } from '../../src/assistant/loop.js'
import type { ScriptReply } from '../../../../tests/support/ai-stand-in.js'
import {
  adminTools,
  ask,
  assistantStore,
  callsThen,
  framesOf,
  parsed,
  runTurn,
  toolTurns,
  viewsOf,
  type AssistantStore,
} from '../support/assistant.js'
import { unaudited } from '../support/write-audit.js'

// The assistant's wording and Enhance with AI through the store's routes, on SQLite, with the ai slot on the Anthropic
// stand-in in `script` mode (tests/support/ai-stand-in.ts).
// - AC-8: the write rule in the prompt names the status a real proposed write's result carries.
// - AC-9: six tool descriptions agree with what their routes do, each expected word read from the route's own answer.
// - AC-10: Enhance asks for the text alone, with room for 1 024 tokens, and answers the reply's text trimmed.
// - AC-11: a cut or declined Enhance reply answers 502 and no suggestion.

let store: AssistantStore

beforeAll(async () => {
  store = await assistantStore()
}, 60_000)

afterAll(async () => {
  await store?.close()
})

beforeEach(() => {
  store.standIn.reset()
})

/** One active product with one variant of `stock` units, through the product service; its ids. */
async function product(name: string, stock = 5): Promise<{ id: string; variantId: string }> {
  const tag = randomUUID().slice(0, 8)
  const made = await store.kernel.services.product.create({
    slug: `stops-${tag}`,
    name,
    description: `${name} for the shop.`,
    status: 'active',
    variants: [
      {
        sku: `STOPS-${tag}`,
        name: 'Default',
        priceMinor: 1200,
        stock,
        lowStockThreshold: 0,
        options: [],
      },
    ],
  })
  await store.kernel.app.relay.drain()
  return { id: made.id, variantId: made.variants[0]!.id }
}

/** Whether `text` holds `word` as a word of its own (a number not inside a longer one). */
const holds = (text: string, word: string | number): boolean =>
  new RegExp(`(^|[^A-Za-z0-9_])${String(word)}([^A-Za-z0-9_]|$)`, 'i').test(text)

function description(tool: string): string {
  const found = adminTools(store).get(tool)
  if (found === undefined) throw new Error(`no tool ${tool}`)
  return found.description
}

function queryDescriptions(tool: string): Record<string, unknown> {
  const properties = (
    adminTools(store).get(tool)?.inputSchema as {
      properties?: Record<string, { description?: unknown }>
    }
  ).properties
  return Object.fromEntries(
    Object.entries(properties ?? {}).map(([key, value]) => [key, value.description]),
  )
}

describe('AC-8: the write rule names the status a proposed write comes back with', () => {
  it('AC-8: a rename the assistant asks for comes back to the model with a status the prompt’s WRITE_RULE line names, beside inbox and applied, and no prompt line says a write becomes a proposal', async () => {
    const { id } = await product('Proposal Lamp')
    store.standIn.script = callsThen([
      { name: 'admin_products_update', args: { id, name: 'Renamed Proposal Lamp' } },
    ])

    const frames = await runTurn(store, ask('Rename the Proposal Lamp.'))

    const views = viewsOf(store.standIn)
    expect(framesOf(frames, 'proposal').length).toBe(1)
    const status = parsed(toolTurns(views[1]!)[0]!)['status']
    expect(typeof status === 'string' && status !== '').toBe(true)
    const lines = views[0]!.system.split('\n')
    expect(lines.filter((line) => line === WRITE_RULE)).toEqual([WRITE_RULE])
    expect(holds(WRITE_RULE, String(status))).toBe(true)
    expect(holds(WRITE_RULE, 'inbox')).toBe(true)
    expect(holds(WRITE_RULE, 'applied')).toBe(true)
    expect(lines.filter((line) => /\bbecomes a proposal\b/i.test(line))).toEqual([])
  })
})

describe('AC-9: each tool description agrees with what its route does', () => {
  it('AC-9: search’s description names how many products the route answers when more match', async () => {
    const term = `Zephyrine${randomUUID().slice(0, 6)}`
    for (let i = 0; i < 7; i++) await product(`${term} Lamp ${i}`)

    const res = await store.admin.send<{ products: unknown[] }>(
      'GET',
      `/api/admin/search?q=${encodeURIComponent(term)}`,
    )

    const answered = res.body.data!.products.length
    expect(res.status).toBe(200)
    expect(answered).toBeLessThan(7)
    expect(holds(description('admin_search'), answered)).toBe(true)
  })

  it('AC-9: unpublish’s and archive’s descriptions name the status the product has afterwards', async () => {
    for (const [tool, action] of [
      ['admin_products_unpublish', 'unpublish'],
      ['admin_products_archive', 'archive'],
    ] as const) {
      const { id } = await product(`Status Lamp ${action}`)

      const acted = await store.admin.send('POST', `/api/admin/products/${id}/${action}`)
      const read = await store.admin.send<{ status: string }>('GET', `/api/admin/products/${id}`)

      expect(acted.status, action).toBe(200)
      const after = read.body.data!.status
      expect(after, action).not.toBe('active')
      expect(holds(description(tool), after), `${tool}: ${after}`).toBe(true)
    }
  })

  it('AC-9: delete’s description names the variants, which are gone with the product afterwards', async () => {
    const { id } = await product('Doomed Lamp')
    const variantsOf = () =>
      store.raw.rows<{ id: string }>('SELECT id FROM variants WHERE product_id = ?', [id])
    const before = (await variantsOf()).length

    const deleted = await store.admin.send('DELETE', `/api/admin/products/${id}`)

    expect(deleted.status).toBeLessThan(300)
    expect((await variantsOf()).length).toBeLessThan(before)
    expect(await variantsOf()).toEqual([])
    expect(holds(description('admin_products_delete'), 'variants')).toBe(true)
  })

  it('AC-9: adjust’s description names the delta and zero, and a delta taking stock below zero is refused, the stock unchanged', async () => {
    const { variantId } = await product('Counted Lamp', 3)
    const stockOf = async () =>
      (
        await store.raw.rows<{ stock: number }>('SELECT stock FROM variants WHERE id = ?', [
          variantId,
        ])
      )[0]!.stock

    const refused = await store.admin.send('POST', `/api/admin/inventory/${variantId}/adjust`, {
      delta: -4,
      reason: 'manual',
    })

    expect(refused.status).toBeGreaterThanOrEqual(400)
    expect(Number(await stockOf())).toBe(3)
    const text = description('admin_inventory_adjust')
    expect(holds(text, 'delta')).toBe(true)
    expect(holds(text, 'zero')).toBe(true)
  })

  it('AC-9: the customers list describes all four query keys; sort names both fields and both directions and each sorts; limit names the default and the maximum the route applies', async () => {
    const at = new Date()
    await unaudited(() =>
      store.kernel.store.transaction(async (tx) => {
        for (let i = 0; i < 205; i++) {
          const id = randomUUID()
          await store.kernel.repos.customer.insert(tx, {
            id,
            email: `sorted-${id}@stops.test`,
            passwordHash: 'not-a-login',
            firstName: 'Sorted',
            lastName: `Shopper ${i}`,
            roles: ['customer'],
            createdAt: at,
            updatedAt: at,
          })
          // Two orders that disagree, so a list sorted by one field is not sorted by the other.
          await store.kernel.repos.customer.incrementStats(
            tx,
            id,
            (i * 7) % 23,
            ((i * 13) % 211) * 100,
            at,
          )
        }
      }),
    )
    const list = (query: string) =>
      store.admin.send<{ customers: Array<Record<string, number>> }>(
        'GET',
        `/api/admin/customers${query}`,
      )

    const byDefault = (await list('')).body.data!.customers.length
    const atMost = (await list('?limit=100000')).body.data!.customers.length
    const keys = queryDescriptions('admin_customers_list')

    expect(byDefault).toBeLessThan(atMost)
    expect(
      ['q', 'sort', 'limit', 'offset'].filter(
        (key) => typeof keys[key] !== 'string' || (keys[key] as string).trim() === '',
      ),
    ).toEqual([])
    const limit = String(keys['limit'])
    expect([holds(limit, byDefault), holds(limit, atMost)]).toEqual([true, true])
    const sort = String(keys['sort'])
    for (const field of ['orderCount', 'totalSpentMinor']) {
      expect(holds(sort, field), field).toBe(true)
      for (const dir of ['asc', 'desc']) {
        expect(holds(sort, dir), dir).toBe(true)
        const values = (await list(`?sort=${field}:${dir}&limit=200`)).body.data!.customers.map(
          (c) => c[field]!,
        )
        const ordered = [...values].sort((a, b) => (dir === 'asc' ? a - b : b - a))
        expect(values, `${field}:${dir}`).toEqual(ordered)
        expect(new Set(values).size, `${field}:${dir}`).toBeGreaterThan(1)
      }
    }
  })
})

const FIELDS = ['description', 'alt', 'title', 'seoDescription'] as const
const NAME = 'Juniper Weekender Bag'

/** The product Enhance is asked about, made once: it has a description to write from. */
let bag: Promise<{ id: string }> | undefined

/** POST the product's enhance route for `field`, the stand-in answering `reply`. */
async function enhance(field: (typeof FIELDS)[number], reply: ScriptReply) {
  const { id } = await (bag ??= product(NAME))
  store.standIn.script = () => reply
  return store.admin.send<{ suggestion: string }>('POST', `/api/admin/products/${id}/enhance`, {
    field,
    context: { name: NAME },
  })
}

describe('AC-10: Enhance asks for the text alone and answers it trimmed', () => {
  it('AC-10: for each field one request names the product in its one user turn, its system asks for no introduction, quotation marks or alternatives, and max_tokens is 1024', async () => {
    for (const field of FIELDS) {
      store.standIn.reset()

      const res = await enhance(field, { text: 'A roomy bag for a weekend away.' })

      expect(res.status, field).toBe(200)
      const views = viewsOf(store.standIn)
      expect(views.length, field).toBe(1)
      const users = views[0]!.turns.filter((t) => t.role === 'user')
      expect(users.length, field).toBe(1)
      expect(users[0]!.content.includes(NAME), field).toBe(true)
      expect(views[0]!.system, field).toMatch(/introduc/i)
      expect(views[0]!.system, field).toMatch(/quot/i)
      expect(views[0]!.system, field).toMatch(/alternative/i)
      expect(
        (store.standIn.requests[0]!.body as Record<string, unknown>)['max_tokens'],
        field,
      ).toBe(1024)
    }
  })

  it('AC-10: property: the suggestion is the reply’s text without the white space around it, otherwise as it came', async () => {
    const space = fc.stringMatching(/^[ \n\t]{0,4}$/)
    const core = fc.string({ minLength: 1, maxLength: 80 }).filter((s) => s.trim() !== '')
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...FIELDS),
        space,
        core,
        space,
        async (field, a, text, b) => {
          const res = await enhance(field, { text: `${a}${text}${b}` })

          expect(res.status).toBe(200)
          expect(res.body.data!.suggestion).toBe(`${a}${text}${b}`.trim())
        },
      ),
      { numRuns: 40 },
    )
  })

  it('AC-10: a reply that is only white space answers as an empty reply does, a provider fault and no suggestion', async () => {
    for (const field of FIELDS) {
      const empty = await enhance(field, { text: '' })
      const blank = await enhance(field, { text: ' \n\t ' })

      expect(empty.body.error?.code, field).toBe('adapter.unexpected_response')
      expect([blank.status, blank.body.error?.code], field).toEqual([
        empty.status,
        empty.body.error?.code,
      ])
      expect(blank.body.data, field).toBeUndefined()
    }
  })
})

describe('AC-11: a cut or declined Enhance reply offers nothing to apply', () => {
  it('AC-11: for each field, a reply cut at max_tokens answers 502 admin.enhance_cut, and one declined with or without text answers 502 admin.enhance_refused, none with a suggestion', async () => {
    const cases: Array<{ reply: ScriptReply; code: string }> = [
      {
        reply: { text: 'A roomy bag for a weekend away, with a', stop: 'max_tokens' },
        code: 'admin.enhance_cut',
      },
      { reply: { text: 'A roomy bag for', stop: 'refusal' }, code: 'admin.enhance_refused' },
      { reply: { stop: 'refusal' }, code: 'admin.enhance_refused' },
    ]
    for (const field of FIELDS) {
      for (const { reply, code } of cases) {
        const res = await enhance(field, reply)
        const label = JSON.stringify({ field, reply })

        expect([res.status, res.body.error?.code], label).toEqual([502, code])
        expect(res.body.data, label).toBeUndefined()
      }
    }
  })
})
