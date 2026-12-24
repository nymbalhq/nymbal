import { randomUUID } from 'node:crypto'
import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  EVT_CATEGORY_CREATED,
  EVT_CATEGORY_DELETED,
  EVT_CATEGORY_UPDATED,
  EVT_PRODUCT_UPDATED,
  type Category,
} from '@nymbalhq/types'
import { adminSession, IDEMPOTENCY_KEY, type AdminSession } from '../support/audit-http.js'
import { eventsAfter, payloadOf } from '../support/correlation.js'
import { serveKernel, type ServedKernel } from '../support/http.js'
import { createKernel, type Kernel } from '../support/kernel.js'
import { maxSeq } from '../support/outbox.js'
import { openRaw, type RawReader } from '../support/raw.js'

// The admin category routes over HTTP on a served kernel (SQLite), with the projections running: what an admin asks
// for is answered, stored and, once the relay has delivered, served by the storefront's reads.

interface ProductDoc {
  id: string
  slug: string
  categories: Array<{ id: string; slug: string; name: string }>
}

interface DeleteAnswer {
  ok: true
  detachedProducts: number
  movedChildren: number
}

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

let k: Kernel
let served: ServedKernel
let raw: RawReader
let admin: AdminSession

beforeAll(async () => {
  k = await createKernel({ dialect: 'sqlite' })
  served = await serveKernel(k)
  raw = openRaw(k.dialect, k.target)
  admin = await adminSession(k, served.baseUrl)
}, 60_000)

afterAll(async () => {
  await raw?.close()
  await served?.stop()
})

const tag = () => randomUUID().slice(0, 8)

/** A category made through the service, as the importer makes them, so a test's red is the route it is about. */
async function seedCategory(
  over: { parentId?: string | null; position?: number; name?: string } = {},
): Promise<Category> {
  const t = tag()
  return k.services.category.create({ slug: `cat-${t}`, name: over.name ?? `Cat ${t}`, ...over })
}

async function seedProduct(categoryIds: string[]): Promise<{ id: string; slug: string }> {
  const t = tag()
  const product = await k.services.product.create({
    slug: `prod-${t}`,
    name: `Product ${t}`,
    status: 'active',
    categoryIds,
    variants: [
      {
        sku: `CAT-${t}`,
        name: 'Default',
        priceMinor: 1000,
        stock: 5,
        lowStockThreshold: 0,
        options: [],
      },
    ],
  })
  return { id: product.id, slug: product.slug }
}

const drain = () => k.app.relay.drain()

async function adminList(): Promise<Category[]> {
  const res = await admin.send<Category[]>('GET', '/api/admin/categories')
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return res.body.data!
}

async function storefrontCategories(): Promise<Category[]> {
  const res = await admin.send<Category[]>('GET', '/api/categories')
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return res.body.data!
}

/** The product slugs `GET /api/products?category=` lists under a category slug. */
async function listedUnder(categorySlug: string): Promise<string[]> {
  const res = await admin.send<{ items: Array<{ slug: string }> }>(
    'GET',
    `/api/products?category=${encodeURIComponent(categorySlug)}&limit=100`,
  )
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return res.body.data!.items.map((p) => p.slug).sort()
}

async function servedProduct(slug: string): Promise<ProductDoc> {
  const res = await admin.send<ProductDoc>('GET', `/api/products/${slug}`)
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return res.body.data!
}

async function storedRow(id: string) {
  return raw.one<Record<string, unknown>>('SELECT * FROM categories WHERE id = ?', [id])
}

/** The ids of the logged events of `type` after `seq` whose payload names one of `ids` by `idOf`. */
async function eventIdsAfter(
  seq: number,
  type: string,
  idOf: (payload: Record<string, unknown>) => unknown,
): Promise<string[]> {
  return (await eventsAfter(raw, seq))
    .filter((row) => row.type === type)
    .map((row) => String(idOf(payloadOf(row))))
}

const categoryIdOf = (p: Record<string, unknown>) => (p['category'] as Category).id
const productIdOf = (p: Record<string, unknown>) => (p['product'] as { id: string }).id

describe('admin categories: delete', () => {
  it('AC-4: after DELETE the storefront lists neither the category nor any product under it, its children sit under its former parent, and its products keep and are listed under their other categories', async () => {
    const parent = await seedCategory()
    const target = await seedCategory({ parentId: parent.id })
    const children = [
      await seedCategory({ parentId: target.id }),
      await seedCategory({ parentId: target.id }),
    ]
    const other = await seedCategory()
    const both = await seedProduct([target.id, other.id])
    const only = await seedProduct([target.id])
    await drain()
    expect(await listedUnder(target.slug), 'listed before the delete').toEqual(
      [both.slug, only.slug].sort(),
    )

    const res = await admin.send<DeleteAnswer>('DELETE', `/api/admin/categories/${target.id}`)
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body.data).toEqual({ ok: true, detachedProducts: 2, movedChildren: 2 })
    await drain()

    const storefront = await storefrontCategories()
    expect(storefront.filter((c) => c.id === target.id)).toEqual([])
    expect(children.map((child) => storefront.find((c) => c.id === child.id)?.parentId)).toEqual(
      children.map(() => parent.id),
    )
    expect(await listedUnder(target.slug)).toEqual([])
    expect((await servedProduct(both.slug)).categories.map((c) => c.id)).toEqual([other.id])
    expect((await servedProduct(only.slug)).categories.map((c) => c.id)).toEqual([])
    expect(await listedUnder(other.slug)).toEqual([both.slug])
  })

  it('AC-8: k = 2-4 concurrent DELETEs with one Idempotency-Key detach each product once, publish one category.deleted, and answer alike', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 4 }), async (n) => {
        const target = await seedCategory()
        const products = [await seedProduct([target.id]), await seedProduct([target.id])]
        await drain()
        const before = await maxSeq(raw)
        const key = `cat-delete.${randomUUID()}`

        const answers = await Promise.all(
          Array.from({ length: n }, () =>
            admin.send<DeleteAnswer>('DELETE', `/api/admin/categories/${target.id}`, undefined, {
              [IDEMPOTENCY_KEY]: key,
            }),
          ),
        )
        const context = JSON.stringify(answers.map((a) => [a.status, a.replayed, a.body]))

        expect(
          answers.map((a) => a.status),
          context,
        ).toEqual(answers.map(() => 200))
        expect(
          answers.map((a) => a.body.data),
          context,
        ).toEqual(answers.map(() => ({ ok: true, detachedProducts: 2, movedChildren: 0 })))
        const deleted = await eventIdsAfter(before, EVT_CATEGORY_DELETED, (p) => p['categoryId'])
        expect(deleted, context).toEqual([target.id])
        const updated = (await eventIdsAfter(before, EVT_PRODUCT_UPDATED, productIdOf)).sort()
        expect(updated, context).toEqual(products.map((p) => p.id).sort())
      }),
      { numRuns: 4 },
    )
  }, 60_000)
})

describe('admin categories: reorder', () => {
  it('AC-5: property: for any permutation of one parent’s n children, reorder answers them in that order at 0..n-1, the admin list keeps that order, and one category.updated goes out per child whose position changed', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 6 }).chain((n) =>
          fc.record({
            initial: fc.array(fc.integer({ min: 0, max: 3 }), { minLength: n, maxLength: n }),
            order: fc.shuffledSubarray(
              Array.from({ length: n }, (_, i) => i),
              { minLength: n, maxLength: n },
            ),
          }),
        ),
        async ({ initial, order }) => {
          const parent = await seedCategory()
          const children: Category[] = []
          for (const position of initial) {
            children.push(await seedCategory({ parentId: parent.id, position }))
          }
          const ids = order.map((i) => children[i]!.id)
          const before = await maxSeq(raw)

          const res = await admin.send<Category[]>('POST', '/api/admin/categories/reorder', {
            parentId: parent.id,
            ids,
          })

          const context = JSON.stringify({ initial, order, answer: res.body })
          expect(res.status, context).toBe(200)
          expect(
            res.body.data!.map((c) => c.id),
            context,
          ).toEqual(ids)
          expect(
            res.body.data!.map((c) => c.position),
            context,
          ).toEqual(ids.map((_, at) => at))
          const listed = (await adminList()).filter((c) => ids.includes(c.id)).map((c) => c.id)
          expect(listed, context).toEqual(ids)
          const changed = order
            .filter((child, at) => initial[child] !== at)
            .map((child) => children[child]!.id)
            .sort()
          const updated = (await eventIdsAfter(before, EVT_CATEGORY_UPDATED, categoryIdOf)).sort()
          expect(updated, context).toEqual(changed)
        },
      ),
      { numRuns: 10 },
    )
  }, 60_000)

  it('AC-5: ids that omit a child, repeat one, or name another parent’s child are 400 category.reorder_mismatch and change no position', async () => {
    const parent = await seedCategory()
    const [a, b, c] = [
      await seedCategory({ parentId: parent.id, position: 2 }),
      await seedCategory({ parentId: parent.id, position: 0 }),
      await seedCategory({ parentId: parent.id, position: 1 }),
    ]
    const elsewhere = await seedCategory({ parentId: (await seedCategory()).id })
    const positions = () =>
      raw.rows<{ id: string; position: number }>(
        'SELECT id, position FROM categories WHERE parent_id IN (?, ?) ORDER BY id',
        [parent.id, elsewhere.parentId],
      )
    const stored = await positions()
    const before = await maxSeq(raw)
    const mismatched = [
      [a.id, b.id],
      [a.id, b.id, c.id, a.id],
      [a.id, b.id, elsewhere.id],
      [a.id, b.id, c.id, elsewhere.id],
    ]

    const answers = []
    for (const ids of mismatched) {
      const res = await admin.send('POST', '/api/admin/categories/reorder', {
        parentId: parent.id,
        ids,
      })
      answers.push([res.status, res.body.error?.code])
    }

    expect(answers).toEqual(mismatched.map(() => [400, 'category.reorder_mismatch']))
    expect(await positions()).toEqual(stored)
    expect(await eventIdsAfter(before, EVT_CATEGORY_UPDATED, categoryIdOf)).toEqual([])
  })
})

describe('admin categories: create and update', () => {
  it('AC-6: POST answers 201 with the category, which the admin list holds at once and the storefront lists once projected', async () => {
    const parent = await seedCategory()
    const body = {
      slug: `summer-${tag()}`,
      name: 'Summer',
      description: 'Hot days',
      parentId: parent.id,
      position: 4,
    }

    const res = await admin.send<Category>('POST', '/api/admin/categories', body)

    expect(res.status, JSON.stringify(res.body)).toBe(201)
    const created = res.body.data!
    expect(created).toMatchObject(body)
    expect((await adminList()).find((c) => c.id === created.id)).toEqual(created)
    await drain()
    const projected = (await storefrontCategories()).find((c) => c.id === created.id)
    expect(projected && { slug: projected.slug, parentId: projected.parentId }).toEqual({
      slug: created.slug,
      parentId: created.parentId,
    })
  })

  it('AC-6: property: a slug of lowercase letters and digits in single-hyphen runs, up to 80 long, is created as sent', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.stringMatching(SLUG).filter((s) => s.length <= 71),
        async (stem) => {
          const slug = `${stem}-${tag()}`
          const res = await admin.send<Category>('POST', '/api/admin/categories', {
            slug,
            name: 'Generated',
          })
          expect(res.status, JSON.stringify({ slug, answer: res.body })).toBe(201)
          expect(res.body.data!.slug).toBe(slug)
          expect(await raw.count('categories', 'slug = ?', [slug])).toBe(1)
        },
      ),
      { numRuns: 12 },
    )
    const longest = `${'a'.repeat(71)}-${tag()}`
    expect(longest.length).toBe(80)
    const res = await admin.send('POST', '/api/admin/categories', { slug: longest, name: 'Long' })
    expect(res.status, JSON.stringify(res.body)).toBe(201)
  }, 60_000)

  it('AC-6: a taken slug, a slug no URL rule allows, a blank name, a long description, a bad position and an unknown parent are each 400 and create nothing', async () => {
    const taken = await seedCategory()
    const before = await raw.count('categories')
    const t = tag()
    const refused: Array<[Record<string, unknown>, string]> = [
      [{ slug: 'Shoes', name: 'Shoes' }, 'validation.failed'],
      [{ slug: `a--b${t}`, name: 'Double' }, 'validation.failed'],
      [{ slug: `-a${t}`, name: 'Leading' }, 'validation.failed'],
      [{ slug: `a${t}-`, name: 'Trailing' }, 'validation.failed'],
      [{ slug: `${'b'.repeat(72)}-${t}`, name: 'Long' }, 'validation.failed'],
      [{ slug: `blank-${t}`, name: '   ' }, 'validation.failed'],
      [{ slug: `wordy-${t}`, name: 'Wordy', description: 'x'.repeat(2001) }, 'validation.failed'],
      [{ slug: `minus-${t}`, name: 'Minus', position: -1 }, 'validation.failed'],
      [{ slug: `half-${t}`, name: 'Half', position: 1.5 }, 'validation.failed'],
      [{ slug: `orphan-${t}`, name: 'Orphan', parentId: randomUUID() }, 'category.parent_unknown'],
    ]

    const answers = []
    for (const [body] of refused) {
      const res = await admin.send('POST', '/api/admin/categories', body)
      answers.push([res.status, res.body.error?.code])
    }
    const dup = await admin.send('POST', '/api/admin/categories', {
      slug: taken.slug,
      name: 'Again',
    })

    expect(answers).toEqual(refused.map(([, code]) => [400, code]))
    expect([dup.status, dup.body.error?.code]).toEqual([400, 'validation.failed'])
    expect(dup.body.error?.message).toContain(taken.slug)
    expect(await raw.count('categories')).toBe(before)
  })

  it('AC-6: PATCH changes name, description, parent and position and answers the stored row', async () => {
    const category = await seedCategory()
    const parent = await seedCategory()
    const patch = { name: 'Renamed', description: 'Moved here', parentId: parent.id, position: 7 }

    const res = await admin.send<Category>('PATCH', `/api/admin/categories/${category.id}`, patch)

    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body.data).toEqual({ ...category, ...patch })
    expect((await adminList()).find((c) => c.id === category.id)).toEqual(res.body.data)
  })

  it('AC-6: PATCH refuses a slug, a blank name, a 2001-character description, position -1, an unknown parent and a descendant parent, changing nothing, and an unknown id is 404', async () => {
    const category = await seedCategory()
    const child = await seedCategory({ parentId: category.id })
    const stored = await storedRow(category.id)
    const refused: Array<[Record<string, unknown>, string]> = [
      [{ slug: `renamed-${tag()}` }, 'validation.failed'],
      [{ name: '  ' }, 'validation.failed'],
      [{ description: 'x'.repeat(2001) }, 'validation.failed'],
      [{ position: -1 }, 'validation.failed'],
      [{ parentId: randomUUID() }, 'category.parent_unknown'],
      [{ parentId: category.id }, 'category.parent_cycle'],
      [{ parentId: child.id }, 'category.parent_cycle'],
    ]

    const answers = []
    for (const [body] of refused) {
      const res = await admin.send('PATCH', `/api/admin/categories/${category.id}`, body)
      answers.push([res.status, res.body.error?.code])
    }
    const unknown = await admin.send('PATCH', `/api/admin/categories/${randomUUID()}`, {
      name: 'Ghost',
    })

    expect(answers).toEqual(refused.map(([, code]) => [400, code]))
    expect(await storedRow(category.id)).toEqual(stored)
    expect([unknown.status, unknown.body.error?.code]).toEqual([404, 'not_found'])
  })

  it('AC-8: k = 2-4 concurrent POSTs with one Idempotency-Key and one body make one category and one category.created, and every answer carries its id', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 4 }), async (n) => {
        const slug = `once-${tag()}`
        const key = `cat-create.${randomUUID()}`
        const before = await maxSeq(raw)

        const answers = await Promise.all(
          Array.from({ length: n }, () =>
            admin.send<Category>(
              'POST',
              '/api/admin/categories',
              { slug, name: 'Once' },
              { [IDEMPOTENCY_KEY]: key },
            ),
          ),
        )
        const context = JSON.stringify(answers.map((a) => [a.status, a.replayed, a.body]))

        expect(await raw.count('categories', 'slug = ?', [slug]), context).toBe(1)
        const { id } = await raw.one<{ id: string }>('SELECT id FROM categories WHERE slug = ?', [
          slug,
        ])
        expect(
          answers.map((a) => [a.status, a.body.data?.id]),
          context,
        ).toEqual(answers.map(() => [201, id]))
        expect(await eventIdsAfter(before, EVT_CATEGORY_CREATED, categoryIdOf), context).toEqual([
          id,
        ])
      }),
      { numRuns: 4 },
    )
  }, 60_000)
})

/** The dotted paths a 400 names, as the validation issues list them. */
function refusedFields(body: unknown): string[] {
  const { error } = body as {
    error?: { context?: { issues?: Array<{ path: string | string[] }> } }
  }
  return (error?.context?.issues ?? []).map(({ path }) =>
    Array.isArray(path) ? path.join('.') : path,
  )
}

const COPY_KEYS = ['seoTitle', 'seoDescription', 'guide'] as const

/** The three copy fields of an answer, by key; a key the answer lacks is absent. */
const copyOf = (value: object) =>
  Object.fromEntries(
    Object.entries(value).filter(([key]) => COPY_KEYS.some((name) => name === key)),
  )

const COPY = {
  seoTitle: 'Garden tools for small gardens',
  seoDescription: 'Hand tools that fit a balcony or a border.',
  guide: 'Start with a trowel.\n\nThen add a fork.',
}

describe('admin categories: SEO fields and buying guide', () => {
  // Kills: a create that strips the keys, a strict update body that refuses them, or copy stored with the spaces
  // around it.
  it('AC-2: POST and PATCH take an SEO title, an SEO description and a guide, trimmed, and answer what is stored', async () => {
    const made = await admin.send<Category>('POST', '/api/admin/categories', {
      slug: `copy-${tag()}`,
      name: 'Garden tools',
      ...COPY,
    })
    expect(made.status, JSON.stringify(made.body)).toBe(201)
    const created = made.body.data!
    expect(copyOf(created)).toEqual(COPY)
    expect((await adminList()).find((c) => c.id === created.id)).toEqual(created)

    const next = {
      seoTitle: 'Tools for balconies',
      seoDescription: '',
      guide: 'Buy once.\n\nBuy steel.',
    }
    const patched = await admin.send<Category>('PATCH', `/api/admin/categories/${created.id}`, {
      seoTitle: `  ${next.seoTitle} `,
      seoDescription: '   ',
      guide: `\n${next.guide}\n\n`,
    })
    expect(patched.status, JSON.stringify(patched.body)).toBe(200)
    expect(patched.body.data).toEqual({ ...created, ...next })
    expect((await adminList()).find((c) => c.id === created.id)).toEqual(patched.body.data)
  })

  // Kills: an unbounded guide, a limit one off, or a refusal that does not say which field is too long.
  it.each([
    { field: 'seoTitle', max: 300, label: 'SEO title' },
    { field: 'seoDescription', max: 300, label: 'SEO description' },
    { field: 'guide', max: 5000, label: 'Buying guide' },
  ])(
    'AC-2: a $field of $max characters is stored by POST and PATCH; one character more is 400 naming $field and changes nothing',
    async ({ field, max, label }) => {
      const fits = 'x'.repeat(max)
      const over = `${fits}x`
      const made = await admin.send<Category>('POST', '/api/admin/categories', {
        slug: `fits-${tag()}`,
        name: 'Fits',
        [field]: fits,
      })
      expect(made.status, JSON.stringify(made.body)).toBe(201)
      expect(made.body.data).toMatchObject({ [field]: fits })
      const target = await seedCategory()
      const patched = await admin.send<Category>('PATCH', `/api/admin/categories/${target.id}`, {
        [field]: fits,
      })
      expect(patched.status, JSON.stringify(patched.body)).toBe(200)
      expect(patched.body.data).toEqual({ ...target, [field]: fits })

      const stored = await storedRow(target.id)
      const count = await raw.count('categories')
      const refused = [
        await admin.send('POST', '/api/admin/categories', {
          slug: `over-${tag()}`,
          name: 'Over',
          [field]: over,
        }),
        await admin.send('PATCH', `/api/admin/categories/${target.id}`, { [field]: over }),
      ]
      expect(
        refused.map((r) => [r.status, r.body.error?.code, refusedFields(r.body)]),
        'POST, PATCH',
      ).toEqual(refused.map(() => [400, 'validation.failed', [`body.${field}`]]))
      // The admin shows the message alone, so it has to say which field.
      for (const r of refused)
        expect(JSON.stringify(r.body.error)).toContain(`${label}: at most ${max}`)
      expect(await raw.count('categories')).toBe(count)
      expect(await storedRow(target.id)).toEqual(stored)
    },
  )
})

describe('a category PATCH changes only the fields it names', () => {
  // Kills: a default given to the fields POST and PATCH share, so a PATCH that leaves one out clears it.
  it('AC-10: property: for any subset of name, description, parent and the three copy fields, clears included, the named fields are stored and every other keeps its value', async () => {
    const parents = [await seedCategory(), await seedCategory()]
    const text = (value: string) => fc.constantFrom('', value)
    const edits = fc.record(
      {
        name: fc.constantFrom('Renamed', 'Renamed again'),
        description: text('Described again'),
        parentId: fc.constantFrom(null, parents[1]!.id),
        seoTitle: text('Titled again'),
        seoDescription: text('Summed up again'),
        guide: text('Read this.\n\nThen that.'),
      },
      { requiredKeys: [] },
    )
    await fc.assert(
      fc.asyncProperty(edits, async (body) => {
        const made = await admin.send<Category>('POST', '/api/admin/categories', {
          slug: `named-${tag()}`,
          name: 'Garden tools',
          description: 'For small gardens',
          parentId: parents[0]!.id,
          position: 3,
          ...COPY,
        })
        expect(made.status, JSON.stringify(made.body)).toBe(201)
        const before = made.body.data!

        const res = await admin.send<Category>('PATCH', `/api/admin/categories/${before.id}`, body)

        const context = JSON.stringify({ body, answer: res.body })
        expect(res.status, context).toBe(200)
        const stored = (await adminList()).find((c) => c.id === before.id)
        expect(stored, context).toEqual({ ...before, ...body })
      }),
      { numRuns: 25, examples: [[{ name: 'Renamed' }], [{ description: '' }]] },
    )
  }, 60_000)
})

describe('the storefront reads one category with its copy', () => {
  const single = (slug: string) => admin.send<Category>('GET', `/api/categories/${slug}`)

  // Kills: a page read served from a document that never gets the fields, or the guide riding in the list, which every
  // home page and nav fragment carries in its HTML.
  it('AC-3: GET /api/categories/:slug answers the category with its SEO fields and guide, and the new values after an update, while no item of GET /api/categories has any of the three keys', async () => {
    const made = await admin.send<Category>('POST', '/api/admin/categories', {
      slug: `read-${tag()}`,
      name: 'Read',
      description: 'Above the grid',
      ...COPY,
    })
    expect(made.status, JSON.stringify(made.body)).toBe(201)
    const created = made.body.data!
    await drain()

    const first = await single(created.slug)
    expect(first.status, JSON.stringify(first.body)).toBe(200)
    expect(first.body.data).toMatchObject({ ...created, ...COPY })

    const next = { seoTitle: 'Read again', guide: '' }
    const patched = await admin.send('PATCH', `/api/admin/categories/${created.id}`, next)
    expect(patched.status, JSON.stringify(patched.body)).toBe(200)
    await drain()
    expect((await single(created.slug)).body.data).toMatchObject({ ...created, ...COPY, ...next })

    const listed = await storefrontCategories()
    expect(listed.find((c) => c.id === created.id)).toMatchObject({
      slug: created.slug,
      name: created.name,
      description: created.description,
    })
    expect(listed.map(copyOf)).toEqual(listed.map(() => ({})))
  })

  // Kills: an upgraded store whose documents were written before the fields, answering undefined to the page.
  it('AC-3: a stored document without the three keys answers each as an empty string and its other fields as stored', async () => {
    const category = await seedCategory({ name: 'Older' })
    await drain()
    const doc = (await k.documentStore.get<Record<string, unknown>>('categories', category.slug))!
    const older = Object.fromEntries(
      Object.entries(doc).filter(([key]) => !COPY_KEYS.some((name) => name === key)),
    )
    await k.documentStore.put('categories', category.slug, older)
    expect(copyOf((await k.documentStore.get('categories', category.slug))!)).toEqual({})

    const res = await single(category.slug)
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body.data).toMatchObject({
      id: category.id,
      slug: category.slug,
      name: 'Older',
      seoTitle: '',
      seoDescription: '',
      guide: '',
    })
  })

  // Kills: an unknown slug answered 200 with nothing, or the router's own 404, which a page cannot tell from an API
  // that has no such route.
  it('AC-3: an unknown slug answers 404 in the error envelope, naming the slug', async () => {
    const slug = `gone-${tag()}`
    const res = await single(slug)

    expect([res.status, res.body.error?.code]).toEqual([404, 'not_found'])
    expect(res.body.error?.message).toContain(slug)
    expect(res.body.data).toBeUndefined()
  })
})
