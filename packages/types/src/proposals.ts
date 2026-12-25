/** Where an agent's write stands: waiting, decided, then run. */
export type ProposalStatus = 'pending' | 'approved' | 'rejected' | 'applied' | 'failed'

/** `outcome.code` of a row the server stopped before settling, when the store shows its command did not run. */
export const PROPOSAL_INTERRUPTED = 'proposal.interrupted'
/** `outcome.code` of a row the server stopped before settling, when the store cannot show whether its command ran. */
export const PROPOSAL_OUTCOME_UNKNOWN = 'proposal.outcome_unknown'

/** Who decided a proposal: an admin, or a policy the store's config sets. */
export type ProposalDecider =
  | { kind: 'admin'; id: string }
  | { kind: 'policy'; rule: ProposalPolicyRule }

/**
 * The rules that decide a proposal without an admin; `agents.roles.content` only ever rejects its own, and
 * `import.rollback` rejects the import's copy for a product the rollback removes.
 */
export type ProposalPolicyRule =
  | 'agents.mcp.writes'
  | 'agents.autoApprove'
  | 'agents.roles.content'
  | 'import.rollback'

/** One proposal as the admin reads it. A handle's value (a cart id) is never served: only its argument's name. */
export interface ProposalView {
  id: string
  tool: string
  title: string
  command: string
  /** The arguments the agent sent, less its idempotency key and its handles. */
  args: Record<string, unknown>
  handles: string[]
  idempotencyKey: string | null
  status: ProposalStatus
  proposer: { userId: string | null; agent: { name: string; version?: string } }
  correlationId: string
  createdAt: string
  decision?: { by: ProposalDecider; at: string; reason?: string }
  /** What the route answered when the proposal ran. */
  outcome?: { status: number; code?: string; message?: string }
  /** What a pending write would change, read from the store when the proposal is read on its own. */
  preview?: ProposalPreview
  /** What the request does, in words; absent for a command the store does not describe. */
  action?: string
  /** The record the request acts on, read from the store when the proposal is read. */
  target?: ProposalTarget
}

export type ProposalTargetKind =
  | 'product'
  | 'variant'
  | 'order'
  | 'category'
  | 'customer'
  | 'review'

/** One thing read from the store now that helps an admin recognise the record. `money` is minor units of the target's currency. */
export interface ProposalFact {
  label: string
  kind: 'value' | 'money'
  value: string | number
}

/**
 * The record a request acts on: `found` as the store holds it now (a customer by name and email under those keys, any
 * other record by `label`), `gone` when the id it sent names nothing, `new` for a record the request makes.
 */
export type ProposalTarget =
  | {
      state: 'found'
      kind: ProposalTargetKind
      id: string
      label?: string
      facts: ProposalFact[]
      currency?: string
      firstName?: string
      lastName?: string
      email?: string
    }
  | { state: 'gone'; kind: ProposalTargetKind; id: string }
  | { state: 'new'; kind: ProposalTargetKind; label: string; facts: ProposalFact[] }

/** The commands whose pending proposal, read on its own, carries a preview. */
export const PREVIEWED_COMMANDS: readonly string[] = [
  'product.update',
  'inventory.adjust',
  'order.refund',
  'order.cancel',
  'category.update',
]

/** One value a pending write changes, as it is now beside what the write would make it. */
export interface ProposalChange {
  /** What changes, as the admin reads it: "Name", "Price of Large", "Stock", "Refunded", "Status", "Media". */
  label: string
  /** `money`: minor units of `ProposalPreview.currency`; `collection`: item or key counts, with `changed`. */
  kind: 'value' | 'money' | 'collection'
  current: string | number | null
  proposed: string | number | null
  changed?: boolean
}

/** What a pending write changes; no changes when the record it names is gone. */
export interface ProposalPreview {
  changes: ProposalChange[]
  currency: string
}

export interface ProposalPage {
  items: ProposalView[]
  nextCursor: string | null
  /** Every proposal still waiting for a decision, whatever the page holds. */
  pending: number
  /** On the list that leaves an import's copy out: how many of those rows wait, when any do. */
  importCopy?: number
}
