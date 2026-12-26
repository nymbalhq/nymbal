import { v7 as uuidv7 } from 'uuid'
import {
  EVT_PROPOSAL_APPROVED,
  EVT_PROPOSAL_CREATED,
  EVT_PROPOSAL_REJECTED,
  type Logger,
  type ProposalDecider,
  type ProposalPage,
  type ProposalView,
  type RequestAuth,
  ValidationError,
} from '@nymbalhq/types'
import { audit } from '../audit/audit.js'
import type { CommandStore, ReadTx, Tx } from '../db/command-store.js'
import type { EventPublisher } from '../events/publisher.js'
import {
  aboutProposal as about,
  insertOf,
  ProposalError,
  publishSettlement,
  type Executed,
  type Proposal,
} from '../mcp/proposals.js'
import { createProductRepository } from '../repositories/product.js'
import {
  encodeProposalCursor,
  proposalView,
  type ProposalDecision,
  type ProposalQuery,
  type ProposalRecord,
  type ProposalRepository,
} from '../repositories/proposal.js'
import { IMPORT_PROPOSER, importCopyKeyOf } from '../roles/import-copy.js'
import { describeProposal, type PreviewReads } from './proposal-preview.js'

export interface ProposalServiceDeps {
  store: CommandStore
  proposals: ProposalRepository
  publisher: EventPublisher
  logger: Logger
  /** Runs a stored proposal's request through its route as `auth`. */
  execute(row: ProposalRecord, auth: RequestAuth | undefined): Promise<Executed>
  /** The store's records a view names, read at each read of a view. */
  reads: PreviewReads
}

export interface ProposalService {
  /** Keeps a proposal pending; a proposer's repeat under one idempotency key answers the row it already has. */
  propose(p: Proposal): Promise<ProposalView>
  /**
   * Records a proposal already rejected by the content role's own rule, inserted and decided in one transaction so it
   * is never pending; a proposer's repeat under one idempotency key answers the row it already has.
   */
  withhold(p: Proposal, reason: string): Promise<ProposalView>
  /**
   * Approves a pending proposal and runs it as the approving admin; answers the settled row. With `unchanged`, only an
   * import's copy whose product still has the text its key names, or whose product is gone; any other row is left.
   */
  approve(id: string, by: RequestAuth, opts?: { unchanged?: boolean }): Promise<ProposalView>
  reject(id: string, by: RequestAuth, reason?: string): Promise<ProposalView>
  /** Rejects a pending row of the import's by the rollback's rule; false when it was already decided. */
  withdraw(id: string, reason: string): Promise<boolean>
  /**
   * Keeps an agent's call: pending when `by` is null; else approved as it is inserted, in one transaction, and run as
   * `executor`. A repeat under one key answers the row it already has and runs nothing: `executed` is then absent.
   */
  submit(
    p: Proposal,
    by: ProposalDecider | null,
    executor: RequestAuth | undefined,
  ): Promise<{ view: ProposalView; executed?: Executed }>
  /** `get`, `list`, `approve` and `reject` answer each view with what it does and its record, read now. */
  get(id: string): Promise<ProposalView | null>
  /**
   * Newest first; `pending` counts `q.proposerId`'s rows, or every row. With `q.exceptProposerId` (the Inbox leaving
   * an import's copy out) the page also says how many of the rows it leaves out wait, as `importCopy`.
   */
  list(q: ProposalQuery): Promise<ProposalPage>
}

const adminOf = (auth: RequestAuth): ProposalDecider => ({ kind: 'admin', id: auth.userId! })

/**
 * Proposals as rows a person or a policy decides. A decision is one conditional update, so of two deciders one wins
 * and the other is told the status it lost to. The command runs between the decision and the settlement, in no
 * transaction of this service's: a provider command commits its own steps around the money it moves.
 */
export function createProposalService(deps: ProposalServiceDeps): ProposalService {
  const { store, proposals, publisher, logger, execute, reads } = deps
  const products = createProductRepository(store)

  /** The views with their words and records, read now. */
  async function described(views: ProposalView[]): Promise<ProposalView[]> {
    const answered: ProposalView[] = []
    for (const view of views) answered.push({ ...view, ...(await describeProposal(view, reads)) })
    return answered
  }
  const describedOne = async (view: ProposalView) => (await described([view]))[0]!

  /** Moves a pending row to the decision's status and publishes it; `command` names the audited command, if any. */
  function decide(id: string, decision: ProposalDecision, command?: string) {
    return store.transaction(async (tx) => {
      if (command !== undefined) audit.note(command, [{ type: 'proposal', id }])
      if (!(await proposals.decide(tx, id, decision))) throw await refusal(tx, id)
      const row = (await proposals.findById(tx, id))!
      const events = publisher.correlated(row.correlationId)
      const decided = { ...about(row), decidedBy: decision.by }
      await (decision.status === 'approved'
        ? events.publish(EVT_PROPOSAL_APPROVED, decided)
        : events.publish(EVT_PROPOSAL_REJECTED, { ...decided, reason: row.reason }))
      return row
    })
  }

  async function refusal(tx: Tx, id: string): Promise<ProposalError> {
    const row = await proposals.findById(tx, id)
    return row === null
      ? new ProposalError('proposal.not_found', id)
      : new ProposalError('proposal.decided', id, row.status)
  }

  /** Inserts `p` and hands the new row to `created`; a proposer's repeat under one key answers the row it has. */
  async function insertOnce(
    tx: Tx,
    p: Proposal,
    created: (row: ProposalRecord) => Promise<ProposalRecord>,
  ): Promise<ProposalRecord> {
    const id = uuidv7()
    const insert = insertOf(p, id)
    if (!(await proposals.insert(tx, insert))) {
      return (await proposals.findByKey(
        tx,
        insert.proposerId!,
        insert.tool,
        insert.idempotencyKey!,
      ))!
    }
    return created((await proposals.findById(tx, id))!)
  }

  /** Refuses, leaving the row as it is, what an approval of many may not run. */
  async function checkUnchanged(id: string): Promise<void> {
    await store.read(async (tx) => {
      const row = await proposals.findById(tx, id)
      if (row === null) throw new ProposalError('proposal.not_found', id)
      if (row.status !== 'pending') throw new ProposalError('proposal.decided', id, row.status)
      if (row.proposerId !== IMPORT_PROPOSER) {
        throw new ValidationError('only copy an import proposed is approved unchanged', {
          context: { id },
        })
      }
      // A product that is gone runs, and its row settles failed.
      const product = await products.findById(tx, String(row.args['id']))
      if (product !== null && importCopyKeyOf(product) !== row.idempotencyKey) {
        throw new ProposalError('proposal.text_changed', id)
      }
    })
  }

  async function approveAndRun(
    id: string,
    by: ProposalDecider,
    executor: RequestAuth | undefined,
    command?: string,
  ) {
    const row = await decide(id, { status: 'approved', by, at: new Date() }, command)
    return runAndSettle(row, executor)
  }

  /** Runs an approved row as `executor` and settles it by what its route answered. */
  async function runAndSettle(row: ProposalRecord, executor: RequestAuth | undefined) {
    const id = row.id
    const executed = await execute(row, executor)
    const settlement = {
      status: executed.outcome.status < 400 ? ('applied' as const) : ('failed' as const),
      outcome: executed.outcome,
      at: new Date(),
    }
    const settled = await store.transaction(async (tx) => {
      if (await proposals.settle(tx, id, settlement)) {
        await publishSettlement(publisher, row, settlement)
      } else {
        // The sweeper settled the row while its command ran past the bound; this outcome is recorded nowhere else.
        logger.warn(
          { proposalId: id, outcome: executed.outcome },
          'a finished proposal was already settled; its outcome was not recorded',
        )
      }
      return (await proposals.findById(tx, id))!
    })
    return { view: proposalView(settled), executed }
  }

  return {
    async propose(p) {
      const row = await store.transaction((tx) =>
        insertOnce(tx, p, async (created) => {
          await publisher.correlated(p.correlationId).publish(EVT_PROPOSAL_CREATED, about(created))
          return created
        }),
      )
      return proposalView(row)
    },

    async withhold(p, reason) {
      const by: ProposalDecider = { kind: 'policy', rule: 'agents.roles.content' }
      const row = await store.transaction((tx) =>
        insertOnce(tx, p, async (created) => {
          await proposals.decide(tx, created.id, {
            status: 'rejected',
            by,
            at: new Date(p.at),
            reason,
          })
          const decided = (await proposals.findById(tx, created.id))!
          const events = publisher.correlated(p.correlationId)
          await events.publish(EVT_PROPOSAL_CREATED, about(decided))
          await events.publish(EVT_PROPOSAL_REJECTED, { ...about(decided), decidedBy: by, reason })
          return decided
        }),
      )
      return proposalView(row)
    },

    async approve(id, by, opts) {
      if (opts?.unchanged === true) await checkUnchanged(id)
      return describedOne((await approveAndRun(id, adminOf(by), by, 'proposal.approve')).view)
    },

    async reject(id, by, reason) {
      const at = new Date()
      const row = await decide(
        id,
        { status: 'rejected', by: adminOf(by), at, reason },
        'proposal.reject',
      )
      return describedOne(proposalView(row))
    },

    async withdraw(id, reason) {
      const by: ProposalDecider = { kind: 'policy', rule: 'import.rollback' }
      try {
        await decide(id, { status: 'rejected', by, at: new Date(), reason })
        return true
      } catch (err) {
        if (err instanceof ProposalError && err.code === 'proposal.decided') return false
        throw err
      }
    },

    async submit(p, by, executor) {
      let inserted = false
      const row = await store.transaction((tx) =>
        insertOnce(tx, p, async (created) => {
          inserted = true
          const events = publisher.correlated(p.correlationId)
          await events.publish(EVT_PROPOSAL_CREATED, about(created))
          if (by === null) return created
          if (
            !(await proposals.decide(tx, created.id, { status: 'approved', by, at: new Date() }))
          ) {
            throw await refusal(tx, created.id)
          }
          const approved = (await proposals.findById(tx, created.id))!
          await events.publish(EVT_PROPOSAL_APPROVED, { ...about(approved), decidedBy: by })
          return approved
        }),
      )
      if (!inserted || by === null) return { view: proposalView(row) }
      return runAndSettle(row, executor)
    },

    async get(id) {
      const row = await store.read((tx) => proposals.findById(tx, id))
      return row && describedOne(proposalView(row))
    },

    async list(q) {
      const excluded = async (tx: ReadTx, proposerId: string) => {
        const waiting = await proposals.countPending(tx, proposerId)
        return waiting > 0 ? { importCopy: waiting } : {}
      }
      const page = await store.read(async (tx) => {
        const rows = await proposals.list(tx, { ...q, limit: q.limit + 1 })
        const items = rows.slice(0, q.limit)
        return {
          items: items.map(proposalView),
          nextCursor: rows.length > q.limit ? encodeProposalCursor(items.at(-1)!) : null,
          pending: await proposals.countPending(tx, q.proposerId),
          ...(q.exceptProposerId !== undefined && (await excluded(tx, q.exceptProposerId))),
        }
      })
      return { ...page, items: await described(page.items) }
    },
  }
}
