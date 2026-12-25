import { afterEach, describe, expect, it } from 'vitest'
import type { Category, ProductSnapshot } from '@nymbalhq/types'
import { runCategoryReview } from '../../src/roles/category-content.js'
import { goodGuide, guideOf } from '../../src/tests/category-copy.js'
import {
  CATEGORY_TOOL,
  ROLE_RULE,
  contentAi,
  contentDeps,
  dayOf,
  fieldsAskedIn,
  goodCategoryCopy,
  json,
  productIn,
  proposalRows,
  seedCategory,
  seedProduct,
  type CategoryReport,
  type CategorySeed,
  type ContentReply,
  type ContentRequest,
  type ProductSeed,
} from '../support/content-role.js'
import { createKernel, type Kernel } from '../support/kernel.js'
import { openRaw, writeRaw, type RawReader } from '../support/raw.js'

// The content role's category review on a SQLite kernel with an in-process model: which categories it asks about, in
// what order and for which fields, what one request holds, what each answer becomes, and when a category it has asked
// about is asked again.

const kernels: Kernel[] = []
const raws: RawReader[] = []

afterEach(async () => {
  for (const raw of raws.splice(0)) await raw.close()
  for (const k of kernels.splice(0)) await k.close()
})

async function store(): Promise<{ k: Kernel; raw: RawReader }> {
  const k = await createKernel({ dialect: 'sqlite' })
  kernels.push(k)
  const raw = openRaw(k.dialect, k.target)
  raws.push(raw)
  return { k, raw }
}

const ADMIN = { userId: 'admin-acceptance', roles: ['admin'] }
const SKIP: ContentReply = { text: json({ skip: true }) }

/** `n` products of a category, with a description to write from unless `over` says otherwise. */
async function shelve(
  k: Kernel,
  category: Category,
  n: number,
  over: Partial<ProductSeed> = {},
  label = 'item',
): Promise<ProductSnapshot[]> {
  const made: ProductSnapshot[] = []
  for (let i = 0; i < n; i += 1) {
    made.push(
      await seedProduct(k, {
        name: `${category.slug} ${label} ${'abcdef'[i]}`,
        description: 'A roomy bag with a zip pocket.',
        categoryIds: [category.id],
        ...over,
      }),
    )
  }
  return made
}

/** One review whose every request is answered by `reply`, and which categories it asked about. */
async function review(
  k: Kernel,
  categories: readonly Category[],
  role: Record<string, unknown> = {},
  reply: (category: Category, request: ContentRequest) => ContentReply = () => SKIP,
) {
  const model = contentAi((request) => {
    const category = productIn(request, categories)
    return category === undefined ? { text: 'Which category?' } : reply(category, request)
  })
  const report: CategoryReport = await runCategoryReview(contentDeps(k, model.ai, role))
  return {
    report,
    requests: model.requests,
    asked: model.requests.map((r) => productIn(r, categories)?.name),
  }
}

/** Current copy no product or name shares a word with, so a request that holds any of it was sent it. */
const HELD_WORDS = ['quayside', 'rigging', 'mooring', 'tideline', 'windward', 'leeward', 'bowline']

describe('AC-5: which categories a review asks about, in what order and for which fields', () => {
  it('AC-5: blank categories first, then a partly blank one, then one whose title is only too long, each by position; each is asked for its failing fields alone and never sent copy that passes; one with no product with facts, or whose copy passes, is neither asked nor counted', async () => {
    const { k, raw } = await store()
    const long = (name: string) => `${name} for long walks, short trips and quiet days by the water`
    const passing = (name: string) => goodCategoryCopy(name)
    const seeds: Array<Omit<CategorySeed, 'position'>> = [
      {
        ...passing('Harbour Bags'),
        name: 'Harbour Bags',
        seoTitle: long('Harbour Bags'),
        guide: guideOf('Harbour Bags', 3, 500, HELD_WORDS),
      },
      {
        ...passing('Inland Bags'),
        name: 'Inland Bags',
        seoTitle: long('Inland Bags'),
        seoDescription: '',
      },
      { name: 'Alpine Bags' },
      { name: 'Beach Bags' },
      { name: 'City Bags' },
      { ...passing('Desert Bags'), name: 'Desert Bags', guide: guideOf('Desert Bags', 6, 3000) },
      { name: 'Evening Bags' },
      { name: 'Forest Bags' },
      { name: 'Garden Bags' },
    ]
    const made: Category[] = []
    for (const [position, seed] of seeds.entries())
      made.push(await seedCategory(k, { ...seed, position }))
    const [H, I, A, B, C, D, E, , G] = made as [
      Category,
      Category,
      Category,
      Category,
      Category,
      Category,
      Category,
      Category,
      Category,
    ]
    for (const category of [H, I, A, B, D]) await shelve(k, category, 4)
    await shelve(k, C, 1)
    const nameOnly = await shelve(k, C, 3, { description: '' }, 'bare')
    await shelve(k, E, 4, { status: 'draft' })
    await shelve(k, G, 4, { description: '' })
    expect([...H.seoTitle].length).toBeGreaterThan(60)

    const first = await review(k, made)

    expect(first.asked).toEqual([A, B, C, I, H].map((c) => c.name))
    expect(first.requests.map(fieldsAskedIn)).toEqual([
      ['seoTitle', 'seoDescription', 'guide'],
      ['seoTitle', 'seoDescription', 'guide'],
      ['seoTitle', 'seoDescription'],
      ['seoTitle', 'seoDescription'],
      ['seoTitle'],
    ])
    const [, , aboutC, , aboutH] = first.requests
    expect(aboutH!.user.includes(H.seoTitle)).toBe(true)
    expect(HELD_WORDS.filter((word) => aboutH!.text.includes(word))).toEqual([])
    expect(aboutH!.text.includes(H.seoDescription)).toBe(false)
    // Only the asked keys are offered, and only their rules told.
    expect(
      ['"seoTitle"', '"seoDescription"', '"guide"', '2400'].map((s) => aboutH!.system.includes(s)),
    ).toEqual([true, false, false, false])
    expect(nameOnly.filter((p) => aboutC!.text.includes(p.name))).toEqual([])
    expect([first.report.candidates, first.report.alreadyAsked]).toEqual([5, 0])
    expect(first.report.asked).toEqual([A, B, C, I, H].map((c) => c.id))
    expect((await proposalRows(raw)).map((r) => r.args['id']).sort()).toEqual(
      [A, B, C, I, H].map((c) => c.id).sort(),
    )

    const bounded: Array<[Record<string, unknown>, string[], number]> = [
      [{ maxCategories: 1 }, [A.name], 5],
      [{ categoryFields: [] }, [], 0],
      [{ categoryFields: ['guide'] }, [A.name, B.name], 2],
    ]
    for (const [role, asked, candidates] of bounded) {
      await writeRaw(k, 'DELETE FROM proposals')
      const run = await review(k, made, role)
      expect([run.asked, run.report.candidates, run.report.stopped], json(role)).toEqual([
        asked,
        candidates,
        null,
      ])
    }
  })
})

describe('AC-6: what one request holds', () => {
  it('AC-6: for a category of fourteen imported products the one request holds the category’s name, description and current copy and the shown facts of the oldest twelve with facts; nothing else of them, of the other two, of a draft or of another category’s products leaves the store; a claim only the thirteenth states is withheld', async () => {
    const { k } = await store()
    const prompt = 'Write in a warm, plain voice and mention the Fenwick workshop by the river.'
    const category = await seedCategory(k, {
      name: 'Harbour Satchels',
      description: '<p>Satchels for the <strong>quayside</strong> &amp; the train</p>',
      seoTitle: 'Old headline',
      seoDescription: 'Brief note.',
    })
    const elsewhere = await seedCategory(k, {
      ...goodCategoryCopy('Moorland Hats'),
      name: 'Moorland Hats',
      position: 1,
    })
    const letters = 'abcdefghijklmn'
    /** An imported product: `letter` marks each of its facts, so what is sent names whose it is. */
    const imported = (letter: string): ProductSeed => ({
      name: `Pouch-${letter}`,
      shortDescription: `<em>Short-${letter}</em> ${'and plain '.repeat(9)}`,
      description: `<p>Early-${letter} ${'and roomy '.repeat(30)} Late-${letter}</p>`,
      metadata: {
        supplier: `Supplier-${letter}`,
        woocommerce: {
          id: 90817200 + letter.charCodeAt(0),
          sku: `ZQX-${letter}`,
          tags: [{ name: `Tag-${letter}`, slug: `tag-${letter}` }],
          taxClass: 'reduced-rate',
          attributes: [
            { name: 'Lining', options: [`Shown-${letter}`], visible: true, variation: false },
            { name: 'Bin', options: [`Hidden-${letter}`], visible: false, variation: false },
          ],
          meta: { batch: `Custom-${letter}` },
        },
      },
      variants: [
        {
          name: 'Large',
          options: [{ name: 'Colour', value: `Value-${letter}` }],
        },
      ],
    })
    // Made youngest first, so the order they were stored in is not their age.
    const products: ProductSnapshot[] = []
    for (const letter of [...letters].reverse()) {
      products.push(
        await seedProduct(k, {
          ...imported(letter),
          // The thirteenth: not sent, so its material supports nothing.
          ...(letter === 'm' && { description: '<p>Early-m in pure linen</p>' }),
          categoryIds: [category.id],
          at: dayOf(letters.indexOf(letter)),
        }),
      )
    }
    const draft = await seedProduct(k, {
      name: 'Pouch-draft',
      description: 'Draft-only words.',
      status: 'draft',
      categoryIds: [category.id],
      at: dayOf(0),
    })
    const other = await seedProduct(k, {
      name: 'Felt Hat',
      description: 'Hat-only words.',
      categoryIds: [elsewhere.id],
      at: dayOf(0),
    })

    const { report, requests } = await review(
      k,
      [category],
      { prompt, categoryFields: ['seoTitle', 'seoDescription', 'guide'], maxCategories: 1 },
      () => ({ text: json({ guide: `${goodGuide(category.name)} Some are in linen.` }) }),
    )

    const [request] = requests
    const user = (request?.user ?? '').replace(/\s+/g, ' ')
    const sentOf = (letter: string) =>
      ['Pouch', 'Short', 'Early', 'Value', 'Shown'].map((mark) => `${mark}-${letter}`)
    const facts = [
      category.name,
      'Satchels for the quayside & the train',
      'Old headline',
      'Brief note.',
      ...[...letters.slice(0, 12)].flatMap(sentOf),
    ]
    const kept = [
      ...[...letters].flatMap((l) =>
        ['Late', 'Supplier', 'Tag', 'Hidden', 'Custom'].map((mark) => `${mark}-${l}`),
      ),
      ...[...letters.slice(12)].flatMap(sentOf),
      ...products.flatMap((p) => [p.id, p.variants[0]!.sku]),
      '908172',
      '908173',
      'ZQX',
      'reduced-rate',
      '2500',
      '25.00',
      '<',
      category.id,
      draft.name,
      'Draft-only',
      other.name,
      'Hat-only',
    ]
    expect(requests.length).toBe(1)
    expect(
      {
        missing: facts.filter((fact) => !user.includes(fact)),
        leaked: kept.filter((word) => user.includes(word)),
        asked: fieldsAskedIn(request!),
      },
      user,
    ).toEqual({ missing: [], leaked: [], asked: ['seoTitle', 'seoDescription', 'guide'] })

    const system = request!.system.replace(/\s+/g, ' ')
    const told = [
      prompt,
      '400',
      '2400',
      /\b2 to 8 paragraphs\b/i,
      /\bblank line\b/i,
      /\bprices?\b/i,
      /\blinks?\b/i,
    ]
    expect(
      told.filter((rule) =>
        typeof rule === 'string' ? !system.includes(rule) : !rule.test(system),
      ),
      system,
    ).toEqual([])
    expect([request!.tools, request!.maxTokens]).toEqual([[], 1536])

    expect(report.withheld.map((w) => [w.categoryId, w.reason, w.detail])).toEqual([
      [category.id, 'unsupported_claim', ['linen']],
    ])
  })
})

describe('AC-8: an answer the checks refuse never waits as passed', () => {
  it('AC-8: a claim only a hidden attribute states, a price, an unreadable answer and a key outside the asked fields are each withheld with their reason, a guide for a category whose guide passes included; the same claim is pending when the shop shows it; a skip is recorded; the review goes on after each', async () => {
    const { k, raw } = await store()
    const material = (visible: boolean) => ({
      metadata: {
        woocommerce: {
          attributes: [
            { name: 'Material', options: ['Organic cotton'], visible, variation: false },
          ],
        },
      },
    })
    const own = 'Harbour people wrote this guide themselves, and it is short.'
    const claiming = (name: string) => ({
      ...goodCategoryCopy(name),
      guide: `${goodGuide(name)} Some are in organic cotton.`,
    })
    const cases: Array<{
      name: string
      seed?: Partial<CategorySeed>
      products?: [number, Partial<ProductSeed>]
      reply: string
      /** What the report says: pending, skipped, or a withheld reason and its detail. */
      expect: 'pending' | 'skipped' | [reason: string, detail: string[]]
      /** The keys of the recorded args besides `id`. */
      args: string[]
    }> = [
      {
        name: 'Alpine Bags',
        products: [4, material(false)],
        reply: json(claiming('Alpine Bags')),
        expect: ['unsupported_claim', ['organic', 'cotton']],
        args: ['guide', 'seoDescription', 'seoTitle'],
      },
      {
        name: 'Beach Bags',
        products: [4, material(true)],
        reply: json(claiming('Beach Bags')),
        expect: 'pending',
        args: ['guide', 'seoDescription', 'seoTitle'],
      },
      {
        name: 'City Bags',
        reply: json({ guide: `${goodGuide('City Bags')} Most are under £40.` }),
        expect: ['validation', ['price']],
        args: ['guide'],
      },
      {
        name: 'Desert Bags',
        reply: 'I would rather not answer that.',
        expect: ['unparsed', []],
        args: [],
      },
      {
        name: 'Evening Bags',
        reply: json({ ...goodCategoryCopy('Evening Bags'), name: 'Renamed' }),
        expect: ['field_not_allowed', ['name']],
        args: ['guide', 'seoDescription', 'seoTitle'],
      },
      {
        name: 'Forest Bags',
        reply: json({ seoTitle: 'Forest Bags for daily use', slug: 'renamed' }),
        expect: ['field_not_allowed', ['slug']],
        args: ['seoTitle'],
      },
      {
        // Too few products with facts to write a guide from, so none was asked for.
        name: 'Garden Bags',
        products: [1, {}],
        reply: json(goodCategoryCopy('Garden Bags')),
        expect: ['field_not_allowed', ['guide']],
        args: ['seoDescription', 'seoTitle'],
      },
      {
        // The merchant's own guide passes: a good title does not carry another guide in with it.
        name: 'Harbour Bags',
        seed: { ...goodCategoryCopy('Harbour Bags'), seoTitle: '', guide: own },
        reply: json({ seoTitle: 'Harbour Bags for daily use', guide: goodGuide('Harbour Bags') }),
        expect: ['field_not_allowed', ['guide']],
        args: ['seoTitle'],
      },
      { name: 'Inland Bags', reply: json({ skip: true }), expect: 'skipped', args: [] },
      {
        name: 'Jungle Bags',
        reply: json(goodCategoryCopy('Jungle Bags')),
        expect: 'pending',
        args: ['guide', 'seoDescription', 'seoTitle'],
      },
    ]
    const made: Category[] = []
    for (const [position, { name, seed, products }] of cases.entries()) {
      const category = await seedCategory(k, { ...seed, name, position })
      await shelve(k, category, ...(products ?? ([4, {}] as const)))
      made.push(category)
    }
    const caseOf = (id: unknown) => cases[made.findIndex((c) => c.id === id)]!

    const { report, requests } = await review(k, made, { maxCategories: 20 }, (category) => ({
      text: caseOf(category.id).reply,
    }))

    const told = new Map<string, unknown>([
      ...report.proposed.map((p) => [p.categoryId, 'pending'] as const),
      ...report.skipped.map((s) => [s.categoryId, 'skipped'] as const),
      ...report.withheld.map((w) => [w.categoryId, [w.reason, w.detail]] as const),
    ])
    expect(requests.length).toBe(cases.length)
    expect(made.map((c) => [c.name, told.get(c.id)])).toEqual(cases.map((c) => [c.name, c.expect]))

    const rows = new Map((await proposalRows(raw)).map((r) => [r.args['id'], r]))
    expect(
      made.map((c) => {
        const { id: _id, ...answered } = rows.get(c.id)!.args
        const row = rows.get(c.id)!
        return [c.name, row.status, row.decidedBy, Object.keys(answered).sort()]
      }),
    ).toEqual(
      cases.map((c) => [
        c.name,
        ...(c.expect === 'pending' ? ['pending', null] : ['rejected', ROLE_RULE]),
        c.args,
      ]),
    )
    const harbour = made.find((c) => c.name === 'Harbour Bags')!
    expect((await k.services.category.getById(harbour.id)).guide).toBe(own)
    await expect(
      k.services.proposals.approve(rows.get(harbour.id)!.id, ADMIN),
    ).rejects.toMatchObject({ code: 'proposal.decided' })
  })
})

describe('AC-10: when a category is asked about again', () => {
  it('AC-10: not while its copy and sent facts are unchanged, a price, stock or text past what is sent included; again after its description, a sent fact of a product it already had, or its asked fields change, and once products without facts gain them', async () => {
    const { k } = await store()
    const category = await seedCategory(k, { name: 'Harbour Bags' })
    const bare = await seedCategory(k, { name: 'Garden Bags', position: 1 })
    const [first, second] = (await shelve(k, category, 3, {
      shortDescription: 'A bag for the train.',
    })) as [ProductSnapshot, ProductSnapshot]
    const tail = `A roomy bag. ${'It has a zip pocket and a strap. '.repeat(12)}`
    await k.services.product.update(second.id, { description: tail })
    const plain = await shelve(k, bare, 4, { description: '' })
    const all = [category, bare]
    const seo = { categoryFields: ['seoTitle', 'seoDescription'] }
    const run = async (role: Record<string, unknown> = {}) => {
      const { asked, report } = await review(k, all, role)
      return { asked, alreadyAsked: report.alreadyAsked, candidates: report.candidates }
    }
    const again = { asked: ['Harbour Bags'], alreadyAsked: 0, candidates: 1 }
    const quiet = { asked: [], alreadyAsked: 1, candidates: 0 }

    expect(await run(seo), 'first').toEqual(again)
    expect(await run(seo), 'nothing changed').toEqual(quiet)

    await k.services.product.update(first.id, {
      variants: [{ id: first.variants[0]!.id, priceMinor: 9900 }],
    })
    await writeRaw(k, 'UPDATE variants SET stock = stock + 7 WHERE product_id = ?', [first.id])
    await k.services.product.update(second.id, { description: `${tail} It is lined.` })
    expect(await run(seo), 'a price, stock and unsent text').toEqual(quiet)

    await k.services.category.update(category.id, { description: 'Bags for the ferry.' })
    expect(await run(seo), 'its description').toEqual(again)
    expect(await run(seo), 'its description, once').toEqual(quiet)

    await k.services.product.update(first.id, {
      description: `${first.description} It has a padded sleeve.`,
    })
    expect(await run(seo), 'a fact behind a short description').toEqual(again)

    expect(await run(), 'categoryFields gains guide').toEqual(again)
    expect(await run(), 'categoryFields gains guide, once').toEqual(quiet)

    for (const product of plain.slice(0, 3))
      await k.services.product.update(product.id, { description: 'A slim bag with two handles.' })
    expect(await run(), 'three products gain a description').toEqual({
      asked: ['Garden Bags'],
      alreadyAsked: 1,
      candidates: 1,
    })
  })

  it('AC-10: while its proposal is pending it is not asked again whatever changed, and counts as already asked; once that is decided it is', async () => {
    const { k, raw } = await store()
    const category = await seedCategory(k, { name: 'Harbour Bags' })
    const [product] = await shelve(k, category, 3)
    const run = () =>
      review(k, [category], {}, () => ({ text: json(goodCategoryCopy(category.name)) }))

    expect((await run()).report.proposed.map((p) => p.categoryId)).toEqual([category.id])
    await k.services.category.update(category.id, { description: 'Bags for the ferry.' })
    await k.services.product.update(product!.id, { description: 'A bag with a padded sleeve.' })
    const waiting = await run()

    expect([waiting.asked, waiting.report.candidates, waiting.report.alreadyAsked]).toEqual([
      [],
      0,
      1,
    ])

    const [pending] = await proposalRows(raw)
    expect([pending!.tool, pending!.status]).toEqual([CATEGORY_TOOL, 'pending'])
    await k.services.proposals.reject(pending!.id, ADMIN, 'not this one')

    expect((await run()).asked).toEqual([category.name])
  })
})
