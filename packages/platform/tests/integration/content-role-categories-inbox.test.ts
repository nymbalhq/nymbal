import { createHash } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Category, ProposalView } from '@nymbalhq/types'
import { runCategoryReview } from '../../src/roles/category-content.js'
import { adminSession, type AdminSession } from '../support/audit-http.js'
import {
  AGENT,
  CATEGORY_TOOL,
  PROPOSER,
  contentAi,
  contentDeps,
  goodCategoryCopy,
  json,
  productIn,
  seedCategory,
  seedProduct,
  type CategoryField,
  type ContentRequest,
} from '../support/content-role.js'
import { serveKernel, type ServedKernel } from '../support/http.js'
import { createKernel, type Kernel } from '../support/kernel.js'
import { committedAudit } from '../support/mcp.js'
import { openRaw, type RawReader } from '../support/raw.js'

// The role's category proposals in the merchant's Inbox over HTTP: a pending row an admin can list, read with its
// preview, approve once (the storefront's category read then answers the copy) or reject (nothing changes). Until then
// the review has changed no category, document or audit entry.

let k: Kernel
let served: ServedKernel
let admin: AdminSession
let raw: RawReader

beforeAll(async () => {
  k = await createKernel({ dialect: 'sqlite' })
  served = await serveKernel(k)
  admin = await adminSession(k, served.baseUrl)
  raw = openRaw(k.dialect, k.target)
}, 60_000)

afterAll(async () => {
  await raw?.close()
  await served?.stop()
})

/** A category with blank copy and three products to write a guide from. */
async function blankCategory(name: string, position: number): Promise<Category> {
  const category = await seedCategory(k, { name, position })
  for (const item of ['one', 'two', 'three'])
    await seedProduct(k, {
      name: `${category.slug} item ${item}`,
      description: 'A roomy bag with a zip pocket.',
      categoryIds: [category.id],
    })
  return category
}

/** One review of `categories`, each answered with the copy given for it; the requests it sent. */
async function review(
  categories: readonly Category[],
  copyOf: (category: Category) => Partial<Record<CategoryField, string>>,
): Promise<ContentRequest[]> {
  const model = contentAi((request) => {
    const category = productIn(request, categories)
    return { text: category === undefined ? 'Which category?' : json(copyOf(category)) }
  })
  await runCategoryReview(contentDeps(k, model.ai))
  return model.requests
}

const rowOf = (id: string) =>
  raw.one<Record<string, unknown>>('SELECT * FROM categories WHERE id = ?', [id])

async function docOf(slug: string): Promise<Record<string, unknown>> {
  const answer = await admin.send<Record<string, unknown>>('GET', `/api/categories/${slug}`)
  return answer.body.data ?? { status: answer.status }
}

async function pendingFor(category: Category): Promise<ProposalView[]> {
  const answer = await admin.send<{ items: ProposalView[] }>(
    'GET',
    '/api/admin/proposals?status=pending&limit=100',
  )
  return (answer.body.data?.items ?? []).filter((v) => v.args['id'] === category.id)
}

describe('AC-7: a valid answer waits in the Inbox as the role’s proposal', () => {
  it('AC-7: one pending proposal: tool admin_categories_update, command category.update, args of the id and only the answered fields, agent nymbal-content, proposer role:content, a key of the category and the hash of the text sent; read alone it names the category and shows each answered field beside its current value; no category row, document or audit entry changed', async () => {
    const category = await blankCategory('Harbour Bags', 0)
    const { seoTitle, guide } = goodCategoryCopy(category.name)
    const before = {
      row: await rowOf(category.id),
      doc: await docOf(category.slug),
      audit: await raw.count('audit_entries'),
    }

    const requests = await review([category], () => ({ seoTitle, guide }))

    const listed = await pendingFor(category)
    const sent = createHash('sha256').update(requests[0]!.user).digest('hex').slice(0, 16)
    expect(requests.length).toBe(1)
    expect(
      listed.map((v) => ({
        tool: v.tool,
        command: v.command,
        args: v.args,
        proposer: v.proposer,
        idempotencyKey: v.idempotencyKey,
      })),
    ).toEqual([
      {
        tool: CATEGORY_TOOL,
        command: 'category.update',
        args: { id: category.id, seoTitle, guide },
        proposer: { userId: PROPOSER, agent: { name: AGENT } },
        idempotencyKey: `content.category.${category.id}.${sent}`,
      },
    ])

    const single = await admin.send<ProposalView>('GET', `/api/admin/proposals/${listed[0]!.id}`)
    const preview = single.body.data?.preview
    expect(single.body.data?.target).toEqual({
      state: 'found',
      kind: 'category',
      id: category.id,
      label: category.name,
      facts: [],
    })
    expect(preview?.changes.map((c) => [c.label, c.current, c.proposed])).toEqual([
      ['SEO title', category.seoTitle, seoTitle],
      ['Buying guide', category.guide, guide],
    ])

    expect({
      row: await rowOf(category.id),
      doc: await docOf(category.slug),
      audit: await raw.count('audit_entries'),
    }).toEqual(before)
  })
})

describe('AC-14: an approved category proposal reaches the storefront', () => {
  it('AC-14: approving applies it once, one category.update audit entry by the approving admin, and the storefront’s category read then answers the proposed fields; a second approval is refused; rejecting another leaves its category and document as they were', async () => {
    const approvedOf = await blankCategory('City Bags', 1)
    const rejectedOf = await blankCategory('Desert Bags', 2)
    await review([approvedOf, rejectedOf], (category) => goodCategoryCopy(category.name))
    const [toApprove] = await pendingFor(approvedOf)
    const [toReject] = await pendingFor(rejectedOf)
    const before = { row: await rowOf(rejectedOf.id), doc: await docOf(rejectedOf.slug) }
    const send = (id: string, decision: 'approve' | 'reject', body?: unknown) =>
      admin.send<ProposalView>('POST', `/api/admin/proposals/${id}/${decision}`, body)

    const approved = await send(toApprove!.id, 'approve')
    const again = await send(toApprove!.id, 'approve')
    const rejected = await send(toReject!.id, 'reject', { reason: 'not this copy' })

    expect([
      approved.body.data?.status,
      again.status,
      again.body.error?.code,
      rejected.body.data?.status,
    ]).toEqual(['applied', 409, 'proposal.decided', 'rejected'])
    const copy = goodCategoryCopy(approvedOf.name)
    await vi.waitFor(async () => expect((await docOf(approvedOf.slug))['guide']).toBe(copy.guide), {
      timeout: 10_000,
    })
    const { seoTitle, seoDescription, guide, name } = await docOf(approvedOf.slug)
    expect({ seoTitle, seoDescription, guide, name }).toEqual({ ...copy, name: approvedOf.name })
    expect(
      committedAudit(k.target)
        .filter((e) => e.command === 'category.update')
        .map((e) => [e.subjectIds, e.actorId, e.outcome]),
    ).toEqual([[[approvedOf.id], admin.userId, 'applied']])
    expect({ row: await rowOf(rejectedOf.id), doc: await docOf(rejectedOf.slug) }).toEqual(before)
  })
})
