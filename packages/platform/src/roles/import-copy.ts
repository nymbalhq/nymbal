import { createHash } from 'node:crypto'
import type { ProductSnapshot, ProposalStatus } from '@nymbalhq/types'
import type { Proposal } from '../mcp/proposals.js'
import type { ProposalCursor, ProposalRepository } from '../repositories/proposal.js'

// Copy a model wrote during an import is kept as a proposal a person decides, never written to the product. One row
// per product, from a proposer of its own, so the rows can be listed and approved as a group no outside agent can join.

export const IMPORT_PROPOSER = 'role:import'
export const IMPORT_AGENT = 'nymbal-import'
const UPDATE_TOOL = 'admin_products_update'
const UPDATE_COMMAND = 'product.update'
const PAGE = 200

type CopyText = Pick<
  ProductSnapshot,
  'id' | 'name' | 'description' | 'shortDescription' | 'seoTitle' | 'seoDescription'
>

/** The four texts an import's copy proposes. */
export interface ImportCopyFields {
  description: string
  shortDescription: string
  seoTitle: string
  seoDescription: string
}

/**
 * `import.<product id>.<hash>`, the hash over the product's name and four texts: the key names the text the copy was
 * written to replace. The texts are hashed as a JSON array, so text moved across a field boundary changes it.
 */
export function importCopyKeyOf(product: CopyText): string {
  const texts = [
    product.name,
    product.description,
    product.shortDescription,
    product.seoTitle,
    product.seoDescription,
  ]
  const hash = createHash('sha256').update(JSON.stringify(texts)).digest('hex')
  return `import.${product.id}.${hash}`
}

/** The product.update proposal the import keeps for `product`, as it was read before the model was asked. */
export function importCopyProposal(
  product: CopyText,
  copy: ImportCopyFields,
  correlationId: string,
): Proposal {
  return {
    tool: UPDATE_TOOL,
    command: UPDATE_COMMAND,
    args: {
      id: product.id,
      description: copy.description,
      shortDescription: copy.shortDescription,
      seoTitle: copy.seoTitle,
      seoDescription: copy.seoDescription,
    },
    idempotencyKey: importCopyKeyOf(product),
    caller: { auth: { userId: IMPORT_PROPOSER }, agent: { name: IMPORT_AGENT } },
    correlationId,
    at: new Date().toISOString(),
  }
}

/** Every product the import has proposed copy for, by id, with its row's id and status. */
export async function importCopyRows(
  proposals: ProposalRepository,
): Promise<ReadonlyMap<string, { proposalId: string; status: ProposalStatus }>> {
  const rows = new Map<string, { proposalId: string; status: ProposalStatus }>()
  let cursor: ProposalCursor | undefined
  for (;;) {
    const page = await proposals.store.read((tx) =>
      proposals.list(tx, {
        status: 'all',
        proposerId: IMPORT_PROPOSER,
        tool: UPDATE_TOOL,
        limit: PAGE,
        ...(cursor !== undefined && { cursor }),
      }),
    )
    for (const row of page) {
      const id = row.args['id']
      if (typeof id === 'string' && !rows.has(id)) {
        rows.set(id, { proposalId: row.id, status: row.status })
      }
    }
    if (page.length < PAGE) return rows
    const last = page.at(-1)!
    cursor = { at: last.createdAt, id: last.id }
  }
}
