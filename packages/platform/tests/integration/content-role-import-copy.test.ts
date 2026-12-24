import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import type { ProductSnapshot } from '@nymbalhq/types'
import { runContentRole } from '../../src/roles/content.js'
import { importCopyProposal } from '../../src/roles/import-copy.js'
import {
  contentAi,
  contentDeps,
  dayOf,
  goodCopy,
  json,
  productIn,
  seedProduct,
  type ContentRequest,
} from '../support/content-role.js'
import { createKernel, type Kernel } from '../support/kernel.js'

// The content role beside an import's copy: a product whose import copy still waits has one proposal for its SEO
// fields already, so the role neither pays for nor makes a second.

const kernels: Kernel[] = []

afterEach(async () => {
  for (const k of kernels.splice(0)) await k.close()
})

const ADMIN = { userId: 'admin-acceptance', roles: ['admin'] }

describe('AC-7: the content role and copy an import proposed', () => {
  it('AC-7: a review asks about every product but the one whose import copy waits, and about that one once its row is rejected', async () => {
    const k = await createKernel({ dialect: 'sqlite' })
    kernels.push(k)
    const waiting = await seedProduct(k, { name: 'Alder Tote', at: dayOf(0) })
    const other = await seedProduct(k, { name: 'Birch Tote', at: dayOf(1) })
    const products: ProductSnapshot[] = [waiting, other]
    const row = await k.services.proposals.propose(
      importCopyProposal(
        waiting,
        {
          description: 'Alder Tote: a roomy bag.',
          shortDescription: 'A roomy bag.',
          ...goodCopy('Alder Tote'),
        },
        randomUUID(),
      ),
    )
    const review = async () => {
      const model = contentAi((request: ContentRequest) => ({
        text: json(goodCopy(productIn(request, products)!.name)),
      }))
      const report = await runContentRole(contentDeps(k, model.ai))
      return { asked: report.asked, requests: model.requests.length }
    }

    const whileWaiting = await review()
    await k.services.proposals.reject(row.id, ADMIN)
    const onceRejected = await review()

    // The second review leaves out the other product for the role's own proposal of it, made by the first.
    expect([whileWaiting, onceRejected]).toEqual([
      { asked: [other.id], requests: 1 },
      { asked: [waiting.id], requests: 1 },
    ])
  })
})
