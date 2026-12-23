import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { ProductService } from '../../src/services/product-service.js'
import { assistantStore, viewsOf, type AssistantStore } from '../support/assistant.js'

// Enhance with AI through its route, on SQLite, with the ai slot on the Anthropic stand-in in `script` mode
// (tests/support/ai-stand-in.ts): what the one request holds, what the answer is marked with, and when there is
// nothing to write from. No provider is called.

const FIELDS = ['description', 'alt', 'title', 'seoDescription'] as const
type Field = (typeof FIELDS)[number]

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

type Extra = Partial<Parameters<ProductService['create']>[0]>

/** A product as an import stores it; without `extra` it has a name and one variant with no options. */
async function product(name: string, extra: Extra = {}): Promise<string> {
  const tag = randomUUID().slice(0, 8)
  const made = await store.kernel.services.product.create({
    slug: `enhance-${tag}`,
    name,
    status: 'active',
    variants: [
      { sku: `ENH-${tag}`, name, priceMinor: 1200, stock: 5, lowStockThreshold: 0, options: [] },
    ],
    ...extra,
  })
  await store.kernel.app.relay.drain()
  return made.id
}

async function category(name: string): Promise<string> {
  const made = await store.kernel.services.category.create({
    name,
    slug: `enhance-${randomUUID().slice(0, 8)}`,
  })
  await store.kernel.app.relay.drain()
  return made.id
}

/** POST the product's enhance route, the model answering `text`; the requests it made. */
async function enhance(id: string, field: Field, text: string, context?: Record<string, string>) {
  store.standIn.reset()
  store.standIn.script = () => ({ text })
  const res = await store.admin.send<{ suggestion: string; warnings: string[] }>(
    'POST',
    `/api/admin/products/${id}/enhance`,
    { field, ...(context !== undefined && { context }) },
  )
  const requests = viewsOf(store.standIn).map((view) => ({
    system: view.system,
    users: view.turns.filter((t) => t.role === 'user').map((t) => t.content),
  }))
  return { res, requests }
}

const written = async () => ({
  products: await store.raw.rows('SELECT * FROM products ORDER BY id'),
  variants: await store.raw.rows('SELECT * FROM variants ORDER BY id'),
})

describe('AC-4: Enhance writes from the stored product', () => {
  it('AC-4: for each field, with nothing sent by the form, the one user turn holds the product’s name, descriptions as plain text, options, shown attributes and category names, and none of its hidden attributes, SKU, tags, SEO text or other metadata', async () => {
    const id = await product('Harbour Jacket', {
      description: '<p>A roomy jacket &amp; a <strong>deep</strong> hood.</p>',
      shortDescription: 'Packs into its own pocket.',
      seoTitle: 'Quayside outerwear',
      seoDescription: 'Shrugs off drizzle.',
      categoryIds: [await category('Outerwear')],
      variants: [
        {
          sku: 'HJ-7731',
          name: 'Navy / Tall',
          priceMinor: 9000,
          stock: 3,
          lowStockThreshold: 0,
          options: [
            { name: 'Colour', value: 'Navy' },
            { name: 'Length', value: 'Tall' },
          ],
        },
      ],
      metadata: {
        supplier: 'Braga Mills',
        woocommerce: {
          id: 4471,
          sku: 'WOO-5512',
          tags: [{ name: 'Clearance', slug: 'clearance' }],
          meta: { fabric_origin: 'Portugal' },
          attributes: [
            { name: 'Lining', options: ['Fleece'], visible: true, variation: false },
            { name: 'Cuff', options: ['Ribbed'], visible: false, variation: true },
            { name: 'Warehouse', options: ['Shelf nine'], visible: false, variation: false },
          ],
        },
      },
    })
    const facts = [
      'Harbour Jacket',
      'A roomy jacket & a deep hood.',
      'Packs into its own pocket.',
      'Navy',
      'Tall',
      'Lining: Fleece',
      'Cuff: Ribbed',
      'Outerwear',
    ]
    const kept = [
      'Warehouse',
      'Shelf nine',
      'HJ-7731',
      'WOO-5512',
      '4471',
      'Clearance',
      'Portugal',
      'Braga',
      'Quayside',
      'drizzle',
    ]

    for (const field of FIELDS) {
      const { res, requests } = await enhance(id, field, 'A roomy jacket.')

      expect(res.status, field).toBe(200)
      expect(
        requests.map((r) => r.users.length),
        field,
      ).toEqual([1])
      const turn = requests[0]!.users[0]!.replace(/\s+/g, ' ')
      expect(
        {
          missing: facts.filter((fact) => !turn.includes(fact)),
          leaked: kept.filter((word) => turn.includes(word)),
        },
        `${field}: ${turn}`,
      ).toEqual({ missing: [], leaked: [] })
    }
  })
})

describe('AC-7: a suggestion is marked with what the product does not state', () => {
  const NAME = 'Harbour Bag'
  const CLAIM = 'handmade in 100% cotton'
  const STORED = { description: 'A roomy bag with a zipped pocket.' }
  const LONG =
    'with a roomy main space, a zipped pocket for keys and a strap that sits well on either shoulder, easy to carry between home, the office and a weekend by the sea'
  const FLAGGED: Record<Field, string> = {
    description: `A roomy bag, ${CLAIM}.`,
    alt: `${NAME}, ${CLAIM}`,
    title: `${NAME}, ${CLAIM}, with a roomy zipped pocket inside`,
    seoDescription: `${NAME}, ${CLAIM}, ${LONG}.`,
  }
  const GROUNDED: Record<Field, string> = {
    description: 'A roomy bag with a zipped pocket.',
    alt: `${NAME} with a zipped pocket`,
    title: `${NAME} with a zipped pocket`,
    seoDescription: `${NAME}: a roomy bag with a zipped pocket, made for easy days out and short trips away.`,
  }
  const LIMIT: Partial<Record<Field, number>> = { title: 60, seoDescription: 155 }

  it('AC-7: for each field, copy claiming "handmade in 100% cotton" for a product that states neither answers 200 with the text unchanged and a warning naming all three; an over-long title or SEO description is told its length and limit too; no product is written', async () => {
    const id = await product(NAME, STORED)
    const before = await written()

    for (const field of FIELDS) {
      const text = FLAGGED[field]
      const { res } = await enhance(id, field, text)

      expect([res.status, res.body.data?.suggestion], field).toEqual([200, text])
      const warnings = res.body.data!.warnings
      const limit = LIMIT[field]
      const label = `${field}: ${JSON.stringify(warnings)}`
      // What each sentence must hold, in order: the claims, then for an SEO field its length and limit.
      const held = [
        ['handmade', 'cotton', '100%'],
        ...(limit === undefined ? [] : [[String(text.length), String(limit)]]),
      ]
      expect(warnings?.length, label).toBe(held.length)
      expect(
        held.map((terms, i) => terms.filter((term) => !warnings[i]!.includes(term))),
        label,
      ).toEqual(held.map(() => []))
      expect(text.length, field).toBeGreaterThan(limit ?? 0)
    }
    expect(await written()).toEqual(before)
  })

  it('AC-7: for each field, copy that holds only what the product states answers with no warning', async () => {
    const id = await product(NAME, STORED)
    for (const field of FIELDS) {
      const { res } = await enhance(id, field, GROUNDED[field])

      expect([res.status, res.body.data], field).toEqual([
        200,
        { suggestion: GROUNDED[field], warnings: [] },
      ])
    }
  })

  it('AC-7: the system text sent for a field is that field’s own', async () => {
    const { enhanceSystem } = await import('../../src/roles/enhance.js')
    const id = await product(NAME, STORED)
    const sent: Record<string, string | undefined> = {}
    for (const field of FIELDS) {
      sent[field] = (await enhance(id, field, GROUNDED[field])).requests[0]?.system
    }

    expect(sent).toEqual(Object.fromEntries(FIELDS.map((f) => [f, enhanceSystem(f)])))
    expect(new Set(Object.values(sent)).size).toBe(FIELDS.length)
  })
})

describe('AC-8: nothing to write from', () => {
  const NO_FACTS = {
    code: 'admin.enhance_no_facts',
    message: 'There is nothing to write from yet: add a description, options or attributes first',
  }
  const NEEDS_FACTS: Record<Field, boolean> = {
    description: true,
    seoDescription: true,
    title: false,
    alt: false,
  }

  /** A name, a category and an attribute the shop hides. */
  const bare = async (extra: Extra = {}) =>
    product('Gift Wrap', {
      categoryIds: [await category('Accessories')],
      metadata: {
        woocommerce: {
          attributes: [
            { name: 'Warehouse', options: ['Shelf nine'], visible: false, variation: false },
          ],
        },
      },
      ...extra,
    })

  it('AC-8: with no description, options or shown attributes, stored or left on the form, description and seoDescription answer 422 and make no request, while title and alt make one', async () => {
    const cases: Array<[label: string, id: string, context?: Record<string, string>]> = [
      ['nothing stored, nothing sent', await bare()],
      [
        'nothing stored, a blank form',
        await bare(),
        { name: 'Gift Wrap', description: '', shortDescription: '' },
      ],
      [
        'the stored description emptied on the form',
        await bare({ description: 'Brown paper.' }),
        { name: 'Gift Wrap', description: '', shortDescription: '' },
      ],
    ]
    for (const [what, id, context] of cases) {
      for (const field of FIELDS) {
        const { res, requests } = await enhance(id, field, 'Gift Wrap', context)

        const error = res.body.error
        expect(
          {
            status: res.status,
            error: error && { code: error.code, message: error.message },
            requests: requests.length,
          },
          `${what}: ${field}`,
        ).toEqual(
          NEEDS_FACTS[field]
            ? { status: 422, error: NO_FACTS, requests: 0 }
            : { status: 200, error: undefined, requests: 1 },
        )
      }
    }
  })

  it('AC-8: a description typed and not saved is enough, and is what the request holds', async () => {
    const id = await bare()
    const typed = 'Brown paper with a cotton ribbon.'
    for (const field of FIELDS) {
      const { res, requests } = await enhance(id, field, 'Gift Wrap in brown paper', {
        name: 'Gift Wrap',
        description: typed,
        shortDescription: '',
      })

      expect(res.status, field).toBe(200)
      expect(
        requests.map((r) => r.users.map((turn) => turn.includes(typed))),
        field,
      ).toEqual([[true]])
    }
  })

  it('AC-8: an unknown product id is 404 with no request, whatever the form holds', async () => {
    for (const field of FIELDS) {
      const { res, requests } = await enhance(randomUUID(), field, 'A roomy bag.', {
        name: 'Harbour Bag',
        description: 'A roomy bag.',
      })

      expect([res.status, requests.length], field).toEqual([404, 0])
    }
  })
})
