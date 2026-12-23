import { afterEach, describe, expect, it } from 'vitest'
import type { Category } from '@nymbalhq/types'
import { contentRoleJob } from '../../src/roles/content.js'
import {
  contentAi,
  contentDeps,
  dayOf,
  goodCategoryCopy,
  goodCopy,
  json,
  productIn,
  proposalRows,
  seedCategory,
  seedProduct,
  type Draft,
} from '../support/content-role.js'
import { createKernel, type Kernel } from '../support/kernel.js'
import { ZONE } from '../support/night-shift.js'
import { openRaw, type RawReader } from '../support/raw.js'

// One night of the content role: the product review, then the category review, under one token cap. Products named
// here have copy to fix; the categories' own products have copy that passes, so only the categories ask about them.

const CAP = 1000
/** Monday 13 July 2026: the role's day. */
const NIGHT = {
  runDay: '2026-07-13',
  dataDay: '2026-07-12',
  now: new Date('2026-07-13T02:30:00.000Z'),
  timeZone: ZONE,
}

const kernels: Kernel[] = []
const raws: RawReader[] = []

afterEach(async () => {
  for (const raw of raws.splice(0)) await raw.close()
  for (const k of kernels.splice(0)) await k.close()
})

interface Night {
  /** What was asked about, products and categories by name, in order. */
  asked: Array<string | undefined>
  drafts: Draft[]
  /** The tokens every answer of the night reported. */
  spent: number
  /** Each proposal's record name and status. */
  recorded: Array<[string | undefined, string]>
}

/** The night of a store with these products to fix and these blank categories, `tokens` reported per answer. */
async function nightOf(opts: {
  products: string[]
  categories: string[]
  tokens: (name: string) => number
  fail?: string
}): Promise<Night> {
  const k = await createKernel({ dialect: 'sqlite' })
  kernels.push(k)
  const raw = openRaw(k.dialect, k.target)
  raws.push(raw)
  const named: Array<{ id: string; name: string }> = []
  for (const [i, name] of opts.products.entries())
    named.push(await seedProduct(k, { name, at: dayOf(i) }))
  const categories: Category[] = []
  for (const [position, name] of opts.categories.entries()) {
    const category = await seedCategory(k, { name, position })
    categories.push(category)
    for (const item of ['one', 'two', 'three']) {
      const own = `${category.slug} ${item}`
      await seedProduct(k, { name: own, ...goodCopy(own), categoryIds: [category.id] })
    }
  }
  named.push(...categories)
  const asked: Night['asked'] = []
  const model = contentAi((request) => {
    const about = productIn(request, named)
    asked.push(about?.name)
    if (about === undefined) return { text: 'Which one?' }
    if (about.name === opts.fail) return { fail: true }
    const isCategory = opts.categories.includes(about.name)
    const copy = isCategory ? goodCategoryCopy(about.name) : goodCopy(about.name)
    const tokens = opts.tokens(about.name)
    return {
      text: json(copy),
      usage: { inputTokens: tokens - 100, outputTokens: 100 },
    }
  })
  const job = contentRoleJob(contentDeps(k, model.ai, { maxTokensPerRun: CAP }))
  if (!('run' in job)) throw new Error('the content role is not a run job')
  const drafts: Draft[] = await job.run({} as never, NIGHT)
  return {
    asked,
    drafts,
    spent: model.usages.reduce((n, u) => n + u.inputTokens + u.outputTokens, 0),
    recorded: (await proposalRows(raw)).map((r) => [
      named.find((n) => n.id === r.args['id'])?.name,
      r.status,
    ]),
  }
}

describe('AC-11: one night of the content role, products then categories, under one token cap', () => {
  it('AC-11: when the product review stopped, at the cap or on the provider, no category is asked about and no category draft is given; a night with room left asks about every one after the products and gives no draft', async () => {
    const capped = await nightOf({
      products: ['Alder Tote', 'Birch Tote', 'Cedar Tote'],
      categories: ['Harbour Bags'],
      tokens: () => 600,
    })
    const failed = await nightOf({
      products: ['Alder Tote', 'Birch Tote'],
      categories: ['Harbour Bags'],
      tokens: () => 200,
      fail: 'Birch Tote',
    })

    const clean = await nightOf({
      products: ['Alder Tote', 'Birch Tote'],
      categories: ['Harbour Bags', 'City Bags'],
      tokens: () => 200,
    })

    expect([capped.asked, failed.asked]).toEqual([
      ['Alder Tote', 'Birch Tote'],
      ['Alder Tote', 'Birch Tote'],
    ])
    expect([capped, failed].map((n) => n.drafts.map((d) => d.subject))).toEqual([
      ['run'],
      ['provider'],
    ])
    expect([clean.asked, clean.drafts]).toEqual([
      ['Alder Tote', 'Birch Tote', 'Harbour Bags', 'City Bags'],
      [],
    ])
  })

  it('AC-11: when the product review finished with the night’s tokens at the cap, a store with a category to ask about asks nothing and is told once that the cap stopped it; a store with none is told nothing', async () => {
    const spend = { products: ['Alder Tote', 'Birch Tote'], tokens: () => CAP / 2 }
    const waiting = await nightOf({ ...spend, categories: ['Harbour Bags'] })
    const nothing = await nightOf({ ...spend, categories: [] })

    expect([waiting.asked, nothing.asked]).toEqual([spend.products, spend.products])
    expect(waiting.spent).toBe(CAP)
    expect(
      waiting.drafts.map((d) => [
        d.subject,
        d.facts['stopped'],
        d.facts['asked'],
        d.facts['tokens'],
      ]),
    ).toEqual([['categories', 'token_cap', 0, waiting.spent]])
    expect(nothing.drafts).toEqual([])
  })

  it('AC-11: tokens spent on products count toward the cap: when the first category’s answer crosses it the second is not asked, and the draft’s tokens are the night’s sum', async () => {
    const night = await nightOf({
      products: ['Alder Tote'],
      categories: ['Harbour Bags', 'City Bags'],
      tokens: (name) => (name === 'Alder Tote' ? 400 : 700),
    })

    expect(night.asked).toEqual(['Alder Tote', 'Harbour Bags'])
    expect(night.recorded).toEqual([
      ['Alder Tote', 'pending'],
      ['Harbour Bags', 'pending'],
    ])
    expect(
      night.drafts.map((d) => [d.subject, d.facts['stopped'], d.facts['asked'], d.facts['tokens']]),
    ).toEqual([['categories', 'token_cap', 1, night.spent]])
  })

  it('AC-11: a provider error on the second category keeps the first’s proposal, asks about no third and gives one categories-provider warning', async () => {
    const failed = await nightOf({
      products: ['Alder Tote'],
      categories: ['Harbour Bags', 'City Bags', 'Desert Bags'],
      tokens: () => 200,
      fail: 'City Bags',
    })

    expect(failed.asked).toEqual(['Alder Tote', 'Harbour Bags', 'City Bags'])
    expect(failed.recorded).toEqual([
      ['Alder Tote', 'pending'],
      ['Harbour Bags', 'pending'],
    ])
    expect(failed.drafts.map((d) => [d.subject, d.severity, d.facts['tokens']])).toEqual([
      ['categories-provider', 'warning', failed.spent],
    ])
  })
})
