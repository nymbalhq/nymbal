import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { NymbalConfig } from '@nymbalhq/config'
import type { Category } from '@nymbalhq/types'
import { runCategoryReview } from '../../src/roles/category-content.js'
import {
  CATEGORY_FIELDS,
  ROLE_RULE,
  contentAi,
  contentDeps,
  fieldsAskedIn,
  goodCategoryCopy,
  json,
  productIn,
  proposalRows,
  seedCategory,
  seedProduct,
  type CategoryField,
  type ContentReply,
} from '../support/content-role.js'
import { createKernel, type Kernel } from '../support/kernel.js'
import { eventRows, maxSeq } from '../support/outbox.js'
import { openRaw, writeRaw, type RawReader } from '../support/raw.js'

// No direct writes: whatever the model answers, and whatever the store's agent policy says, a category review changes
// no category, product or variant row and writes no audit row; its only writes are proposals, each pending or rejected
// by the role's own rule, each for a category of the review and holding only the fields it was asked for.

const POLICIES: Array<{
  label: string
  agents: (a: NymbalConfig['agents']) => NymbalConfig['agents']
}> = [
  {
    label: "autoApprove: ['category.update']",
    agents: (a) => ({ ...a, autoApprove: ['category.update'] }),
  },
  { label: "mcp.writes: 'apply'", agents: (a) => ({ ...a, mcp: { ...a.mcp, writes: 'apply' } }) },
]

interface Side {
  k: Kernel
  raw: RawReader
  /** Reviewed: one all blank, one with a passing guide, one with too few products for a guide. */
  categories: Category[]
  /** A category whose copy passes, for answers that name another category. */
  outsider: Category
}

const sides: Side[] = []

beforeAll(async () => {
  for (const policy of POLICIES) {
    const k = await createKernel({
      dialect: 'sqlite',
      configure: (config) => ({ ...config, agents: policy.agents(config.agents) }),
    })
    const { guide } = goodCategoryCopy('Beach Bags')
    const categories = [
      await seedCategory(k, { name: 'Alpine Bags', position: 0 }),
      await seedCategory(k, { name: 'Beach Bags', position: 1, guide }),
      await seedCategory(k, { name: 'City Bags', position: 2 }),
    ]
    const outsider = await seedCategory(k, {
      ...goodCategoryCopy('Desert Bags'),
      name: 'Desert Bags',
      position: 3,
    })
    for (const [i, category] of [...categories, outsider].entries())
      for (const item of i === 2 ? ['one'] : ['one', 'two', 'three'])
        await seedProduct(k, {
          name: `${category.slug} item ${item}`,
          description: 'A roomy bag with a zip pocket.',
          categoryIds: [category.id],
        })
    sides.push({ k, raw: openRaw(k.dialect, k.target), categories, outsider })
  }
}, 60_000)

afterAll(async () => {
  for (const side of sides.splice(0)) {
    await side.raw.close()
    await side.k.close()
  }
})

type Shape =
  | { kind: 'text'; text: string }
  | { kind: 'good'; fields: CategoryField[] }
  | { kind: 'extra'; keys: string[] }
  | { kind: 'other-category' }
  | { kind: 'tool-call' }
  | { kind: 'claim' }

const EXTRA: Record<string, unknown> = {
  name: 'Renamed by the model',
  slug: 'renamed',
  description: 'Rewritten by the model.',
  parentId: null,
  position: 0,
}

const shapeArb: fc.Arbitrary<Shape> = fc.oneof(
  fc.string({ maxLength: 200 }).map((text): Shape => ({ kind: 'text', text })),
  fc.subarray([...CATEGORY_FIELDS]).map((fields): Shape => ({ kind: 'good', fields })),
  fc.subarray(Object.keys(EXTRA), { minLength: 1 }).map((keys): Shape => ({ kind: 'extra', keys })),
  fc.constant<Shape>({ kind: 'other-category' }),
  fc.constant<Shape>({ kind: 'tool-call' }),
  fc.constant<Shape>({ kind: 'claim' }),
)

function replyOf(
  shape: Shape,
  name: string,
  asked: CategoryField[],
  outsider: string,
): ContentReply {
  const copy = goodCategoryCopy(name)
  const answered = Object.fromEntries(asked.map((field) => [field, copy[field]]))
  switch (shape.kind) {
    case 'text':
      return { text: shape.text }
    case 'good':
      return { text: json(Object.fromEntries(shape.fields.map((field) => [field, copy[field]]))) }
    case 'extra':
      return {
        text: json({ ...answered, ...Object.fromEntries(shape.keys.map((k) => [k, EXTRA[k]])) }),
      }
    case 'other-category':
      return { text: json({ id: outsider, ...answered }) }
    case 'tool-call':
      return {
        text: json(answered),
        calls: [{ name: 'admin_categories_update', args: { id: outsider, name: 'Taken over' } }],
      }
    case 'claim':
      return { text: json({ ...answered, seoTitle: `${name} in organic Italian silk` }) }
  }
}

const ALLOWED_EVENTS = new Set(['proposal.created.v1', 'proposal.rejected.v1'])
const GUARDED = ['categories', 'products', 'variants', 'product_categories'] as const

async function guardedRows(raw: RawReader): Promise<string> {
  const tables: Record<string, unknown> = {}
  for (const table of GUARDED) tables[table] = await raw.rows(`SELECT * FROM ${table}`)
  return JSON.stringify(tables)
}

describe('AC-9: a category review makes no direct write, under any agent policy', () => {
  it("AC-9: property: for any model replies (any text, extra keys, another category's id, a tool call, a claim) under autoApprove ['category.update'] or mcp.writes 'apply', no category, product, variant or audit row changes and only proposal events are logged; each new proposal is pending or rejected by agents.roles.content, for a category of the review, holding only id and fields it was asked for", async () => {
    let pending = 0
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: POLICIES.length - 1 }),
        fc.subarray([...CATEGORY_FIELDS], { minLength: 1 }),
        fc.array(shapeArb, { minLength: 3, maxLength: 3 }),
        async (policy, categoryFields, shapes) => {
          const { k, raw, categories, outsider } = sides[policy]!
          await writeRaw(k, 'DELETE FROM proposals')
          const before = {
            rows: await guardedRows(raw),
            audit: await raw.count('audit_entries'),
            seq: await maxSeq(raw),
          }
          const asked = new Map<string, CategoryField[]>()
          const model = contentAi((request) => {
            const category = productIn(request, categories)
            if (category === undefined) return { text: json({ skip: true }) }
            const fields = fieldsAskedIn(request)
            asked.set(category.id, fields)
            return replyOf(
              shapes[categories.indexOf(category)]!,
              category.name,
              fields,
              outsider.id,
            )
          })

          await runCategoryReview(contentDeps(k, model.ai, { categoryFields }))
          await k.app.relay.drain()

          const events = await eventRows(raw, 'seq > ?', [before.seq])
          const added = await proposalRows(raw)
          expect(await guardedRows(raw)).toBe(before.rows)
          expect(await raw.count('audit_entries')).toBe(before.audit)
          expect(events.map((e) => e.type).filter((t) => !ALLOWED_EVENTS.has(t))).toEqual([])
          expect(added.map((row) => row.args['id']).sort()).toEqual([...asked.keys()].sort())
          expect(added.length).toBe(model.requests.length)
          for (const row of added) {
            const waiting = row.status === 'pending' && row.decidedByKind === null
            const refused =
              row.status === 'rejected' &&
              row.decidedByKind === 'policy' &&
              row.decidedBy === ROLE_RULE
            expect({ status: row.status, own: waiting || refused }).toEqual({
              status: row.status,
              own: true,
            })
            const fields: string[] = ['id', ...asked.get(String(row.args['id']))!]
            expect(Object.keys(row.args).filter((key) => !fields.includes(key))).toEqual([])
            if (waiting) pending += 1
          }
        },
      ),
      { numRuns: 36 },
    )
    // The policies had something to apply.
    expect(pending).toBeGreaterThanOrEqual(5)
  }, 180_000)
})
