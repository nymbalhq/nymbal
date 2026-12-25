import fc from 'fast-check'
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  EVT_PROPOSAL_APPLIED,
  EVT_PROPOSAL_APPROVED,
  EVT_PROPOSAL_CREATED,
  EVT_PROPOSAL_FAILED,
  type Logger,
  type ProposalDecider,
  type RequestAuth,
} from '@nymbalhq/types'
import { InMemoryDocumentStore } from '../document-store/in-memory.js'
import { InProcessEventBus } from '../event-bus/in-process.js'
import { createCommandStore, rawClients, type CommandStore } from '../db/command-store.js'
import { runMigrations } from '../db/migrate.js'
import { createEventPublisher, createRelay } from '../index.js'
import { createLogger } from '../logger.js'
import { buildRepositories } from '../repositories/index.js'
import type { ProposalRecord, ProposalRepository } from '../repositories/proposal.js'
import * as sweepers from '../sweepers/index.js'
import { wirePublisher } from '../tests/publisher.js'
import type { EventPublisher } from '../events/publisher.js'
import type { Executed, Proposal } from '../mcp/proposals.js'
import type { PreviewReads } from './proposal-preview.js'
import { createProposalService } from './proposal-service.js'

/** A store that holds none of the records a request names. */
const nothing = async () => null
const NO_RECORDS: PreviewReads = {
  currency: 'GBP',
  product: nothing,
  variant: nothing,
  order: nothing,
  category: nothing,
  customer: nothing,
  review: nothing,
}

// The live settle and a sweep race for one approved row: the conditional settle has one winner, and only the winner
// publishes. A policy's own row is approved as it is inserted, or not there at all. The route is a stub `execute`; the store, the repositories and the publisher are real, on SQLite in memory.

const ADMIN: RequestAuth = { userId: 'admin-1', roles: ['admin'] }
const POLICY: ProposalDecider = { kind: 'policy', rule: 'agents.autoApprove' }
const INTERRUPTED_CODE = 'proposal.interrupted'
const INTERRUPTED_TEXT =
  'The server stopped and this did not go through. Nothing was changed; ask the agent again if you still want it.'

async function harness() {
  const store = createCommandStore(
    // @ts-expect-error minimal config
    { infrastructure: { commandStore: 'sqlite' }, store: { name: 'test', currency: 'GBP' } },
    { sqlitePath: ':memory:' },
  )
  await runMigrations(store, {
    migrationsRoot: new URL('../../migrations', import.meta.url).pathname,
  })
  const repos = buildRepositories(store, new InMemoryDocumentStore({ sweepIntervalMs: 0 }))
  const logger = createLogger({ pretty: false, level: 'error' })
  const publisher = wirePublisher(
    { createEventPublisher, createRelay },
    { store, eventLog: repos.eventLog, eventBus: new InProcessEventBus({ logger }), logger },
  ).publisher
  return { store, proposals: repos.proposal, publisher, logger }
}
type Harness = Awaited<ReturnType<typeof harness>>

async function pendingRow(h: Harness): Promise<string> {
  const id = randomUUID()
  await h.store.transaction((tx) =>
    h.proposals.insert(tx, {
      id,
      tool: 'admin_products_update',
      command: 'product.update',
      args: {},
      handles: null,
      idempotencyKey: null,
      proposerId: 'agent-admin',
      agentName: 'unit-agent',
      agentVersion: null,
      correlationId: randomUUID(),
      createdAt: new Date(),
    }),
  )
  return id
}

/** A `product.update` as the invoker hands it over, under `key` when the agent sent one. */
function proposalOf(args: Record<string, unknown>, key?: string): Proposal {
  return {
    tool: 'admin_products_update',
    command: 'product.update',
    args,
    ...(key !== undefined && { idempotencyKey: key }),
    caller: { auth: ADMIN, agent: { name: 'unit-agent' } },
    correlationId: randomUUID(),
    at: new Date().toISOString(),
  }
}

/** Every proposal row's id and every proposal event's type, oldest first. */
function written(store: CommandStore): { rows: string[]; events: string[] } {
  const clients = rawClients(store)
  if (clients.kind !== 'sqlite') throw new Error('this suite runs on SQLite')
  const rows = clients.raw.prepare('SELECT id FROM proposals ORDER BY created_at, id').all()
  const events = clients.raw
    .prepare("SELECT type FROM events WHERE type LIKE 'proposal.%' ORDER BY seq")
    .all()
  return {
    rows: (rows as Array<{ id: string }>).map((row) => row.id),
    events: (events as Array<{ type: string }>).map((event) => event.type),
  }
}

function settledEvents(store: CommandStore, proposalId: string): string[] {
  const clients = rawClients(store)
  if (clients.kind !== 'sqlite') throw new Error('this suite runs on SQLite')
  const rows = clients.raw
    .prepare('SELECT type, envelope FROM events WHERE type IN (?, ?) ORDER BY seq')
    .all(EVT_PROPOSAL_APPLIED, EVT_PROPOSAL_FAILED) as Array<{ type: string; envelope: string }>
  return rows
    .filter(
      (row) =>
        (JSON.parse(row.envelope) as { payload: { proposalId: string } }).payload.proposalId ===
        proposalId,
    )
    .map((row) => row.type)
}

/** What a sweep does to a row it wins: the conditional settle, then its event. */
function settleAsSweep(h: Harness, row: ProposalRecord): Promise<void> {
  const outcome = { status: 500, code: INTERRUPTED_CODE, message: INTERRUPTED_TEXT }
  return h.store.transaction(async (tx) => {
    if (!(await h.proposals.settle(tx, row.id, { status: 'failed', outcome, at: new Date() }))) {
      return
    }
    await h.publisher.correlated(row.correlationId).publish(EVT_PROPOSAL_FAILED, {
      proposalId: row.id,
      tool: row.tool,
      command: row.command,
      proposerId: row.proposerId,
      agentName: row.agentName,
      outcome,
    })
  })
}

interface StuckSweeperDeps {
  store: CommandStore
  proposals: ProposalRepository
  publisher: EventPublisher
  logger: Logger
  intervalMs?: number
  stuckAfterMs?: number
  now?: () => Date
}

const startSweeper = (
  sweepers as unknown as {
    startStuckProposalSweeper?: (deps: StuckSweeperDeps) => sweepers.SweeperHandle
  }
).startStuckProposalSweeper

function recordingLogger() {
  const entries: { level: string; args: unknown[] }[] = []
  const logger = Object.fromEntries(
    ['trace', 'debug', 'info', 'warn', 'error'].map((level) => [
      level,
      (...args: unknown[]) => void entries.push({ level, args }),
    ]),
  ) as unknown as Logger
  return { logger, entries }
}

describe('createProposalService: a sweep and a live settle', () => {
  it('AC-9: property: one settled event in either order, and a live settle that loses to a sweep during execute leaves the swept row and answers it', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(200, 201, 422, 500),
        fc.constantFrom('approve', 'submit'),
        async (routeStatus, path) => {
          const h = await harness()
          try {
            // A sweep lands while the route runs: the live settle comes second and must lose quietly.
            const losing = recordingLogger()
            const service = createProposalService({
              store: h.store,
              proposals: h.proposals,
              publisher: h.publisher,
              logger: losing.logger,
              execute: async (row) => {
                await settleAsSweep(h, row)
                return { result: {} as never, outcome: { status: routeStatus } }
              },
              reads: NO_RECORDS,
            } as Parameters<typeof createProposalService>[0])

            const view =
              path === 'approve'
                ? await service.approve(await pendingRow(h), ADMIN)
                : (await service.submit(proposalOf({}), POLICY, ADMIN)).view
            const id = view.id

            const stored = await h.store.read((tx) => h.proposals.findById(tx, id))
            expect(settledEvents(h.store, id)).toEqual([EVT_PROPOSAL_FAILED])
            expect(stored!.status).toBe('failed')
            expect(stored!.outcomeCode).toBe(INTERRUPTED_CODE)
            expect(view.status).toBe(stored!.status)
            expect(view.outcome?.code).toBe(INTERRUPTED_CODE)
            expect(losing.entries).toEqual([
              {
                level: 'warn',
                args: [
                  { proposalId: id, outcome: { status: routeStatus } },
                  expect.stringMatching(/not recorded/),
                ],
              },
            ])

            // The other order: the live settle wins and a sweep holding a stale read of the row publishes nothing.
            const liveFirst = await pendingRow(h)
            const winning = recordingLogger()
            const live = createProposalService({
              store: h.store,
              proposals: h.proposals,
              publisher: h.publisher,
              logger: winning.logger,
              execute: async () => ({ result: {} as never, outcome: { status: 200 } }),
              reads: NO_RECORDS,
            } as Parameters<typeof createProposalService>[0])
            await live.approve(liveFirst, ADMIN)
            expect(winning.entries).toEqual([])
            const settled = await h.store.read((tx) => h.proposals.findById(tx, liveFirst))
            const staleSweep = startSweeper?.({
              store: h.store,
              proposals: {
                ...h.proposals,
                listStuck: async () => [{ ...settled!, status: 'approved' }],
              } as ProposalRepository,
              publisher: h.publisher,
              logger: h.logger,
              intervalMs: 3_600_000,
              stuckAfterMs: 1,
              now: () => new Date(Date.now() + 3_600_000),
            })
            try {
              await staleSweep?.tick()
            } finally {
              staleSweep?.stop()
            }
            expect(settledEvents(h.store, liveFirst)).toEqual([EVT_PROPOSAL_APPLIED])
            expect((await h.store.read((tx) => h.proposals.findById(tx, liveFirst)))!.status).toBe(
              'applied',
            )
          } finally {
            await h.store.close()
          }
        },
      ),
      { numRuns: 6 },
    )
  })
})

describe('createProposalService: a call its decider approves', () => {
  const deciders = fc.constantFrom<ProposalDecider>(
    POLICY,
    { kind: 'policy', rule: 'agents.mcp.writes' },
    { kind: 'admin', id: 'admin-1' },
  )

  function serviceOf(
    h: Harness,
    execute: (row: ProposalRecord) => Promise<Executed>,
    proposals: ProposalRepository = h.proposals,
  ) {
    const { store, publisher, logger } = h
    return createProposalService({
      store,
      proposals,
      publisher,
      logger,
      execute,
      reads: NO_RECORDS,
    })
  }

  it('AC-6: property: submit with a decider runs the call once, on a row already approved by that decider with created then approved published, and answers what it ran; a repeat under its key answers the row and runs nothing', async () => {
    const h = await harness()
    try {
      await fc.assert(
        fc.asyncProperty(deciders, fc.constantFrom(200, 201, 422), async (by, status) => {
          const before = written(h.store).events.length
          const seen: unknown[] = []
          const answer = { result: {} as never, outcome: { status } }
          const service = serviceOf(h, async (row) => {
            const stored = await h.store.read((tx) => h.proposals.findById(tx, row.id))
            const events = written(h.store).events.slice(before)
            seen.push([stored!.status, stored!.decidedByKind, stored!.decidedBy, events])
            return answer
          })
          const proposal = proposalOf({ id: 'p-1' }, `agent:${randomUUID()}`)

          const first = await service.submit(proposal, by, ADMIN)
          const repeat = await service.submit(proposal, by, ADMIN)

          expect(seen).toEqual([
            [
              'approved',
              by.kind,
              by.kind === 'admin' ? by.id : by.rule,
              [EVT_PROPOSAL_CREATED, EVT_PROPOSAL_APPROVED],
            ],
          ])
          expect(first.executed).toEqual(answer)
          expect(first.view.status).toBe(status < 400 ? 'applied' : 'failed')
          expect(repeat.view).toEqual(first.view)
          expect(repeat.executed).toBeUndefined()
          expect(written(h.store).events.slice(before)).toEqual([
            EVT_PROPOSAL_CREATED,
            EVT_PROPOSAL_APPROVED,
            status < 400 ? EVT_PROPOSAL_APPLIED : EVT_PROPOSAL_FAILED,
          ])
        }),
        { numRuns: 12 },
      )
    } finally {
      await h.store.close()
    }
  })

  it('AC-6: property: when the decision throws, before or after it is written, or answers false, submit rejects, nothing runs, and no row and no event is left', async () => {
    const h = await harness()
    try {
      await fc.assert(
        fc.asyncProperty(
          deciders,
          fc.constantFrom('answers false', 'throws', 'throws once written'),
          fc.boolean(),
          async (by, failure, keyed) => {
            const before = written(h.store)
            let runs = 0
            const service = serviceOf(
              h,
              async () => {
                runs += 1
                return { result: {} as never, outcome: { status: 200 } }
              },
              {
                ...h.proposals,
                decide: async (...args) => {
                  if (failure === 'answers false') return false
                  if (failure === 'throws once written') await h.proposals.decide(...args)
                  throw new Error('the decision failed')
                },
              },
            )
            const proposal = proposalOf({ id: 'p-1' }, keyed ? `agent:${randomUUID()}` : undefined)

            const outcome = await service.submit(proposal, by, ADMIN).then(
              () => 'answered',
              () => 'rejected',
            )

            expect(outcome).toBe('rejected')
            expect(runs).toBe(0)
            expect(written(h.store)).toEqual(before)
          },
        ),
        { numRuns: 12 },
      )
    } finally {
      await h.store.close()
    }
  })

  it('AC-7: property: propose and withhold under a used key with other arguments answer the first row as it stands and write nothing', async () => {
    const h = await harness()
    try {
      const service = serviceOf(h, async () => {
        throw new Error('nothing here is approved')
      })
      const send = (how: 'propose' | 'withhold', p: Proposal) =>
        how === 'propose' ? service.propose(p) : service.withhold(p, 'a claim the page lacks')
      const how = fc.constantFrom('propose' as const, 'withhold' as const)
      await fc.assert(
        fc.asyncProperty(
          how,
          how,
          fc.uniqueArray(fc.string(), { minLength: 2, maxLength: 2 }),
          async (firstHow, secondHow, [words, otherWords]) => {
            const key = `content:${randomUUID()}`
            const first = await send(firstHow, proposalOf({ description: words }, key))
            const before = written(h.store)

            const second = await send(secondHow, proposalOf({ description: otherWords }, key))

            expect(second).toEqual(first)
            expect(second.args).toEqual({ description: words })
            expect(written(h.store)).toEqual(before)
          },
        ),
        { numRuns: 16 },
      )
    } finally {
      await h.store.close()
    }
  })
})
