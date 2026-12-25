import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { Caller, Logger, ProposalView } from '@nymbalhq/types'
import { requireRole } from '../routes/role-middleware.js'
import { routeSchemas } from '../routes/schemas.js'
import { contentOf } from '../../tests/support/mcp.js'
import { createInvoker } from './invoke.js'
import type { Proposal } from './proposals.js'
import { toolsOf } from './registry.js'
import { RouteTable } from './route-table.js'

// An admin approves the arguments the card shows, so a request keeps those its tool takes and no other: an argument no
// part of the route declares never runs, and beside the real ones it can only mislead. The invoker is the real one over
// the real route registry; the proposal store under it keeps what it is handed.

const silent: Logger = {
  trace: () => undefined,
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => silent,
}
const ADMIN: Caller = {
  auth: { userId: 'admin-1', roles: ['admin'] },
  agent: { name: 'acceptance' },
}

const COMMANDS = Object.entries(routeSchemas).filter(
  ([key, entry]) =>
    key.includes(' /api/admin/') && typeof entry.command === 'string' && entry.tool !== false,
)

/** Every admin command tool, each call kept as the store would keep it and never run. */
function commandTools() {
  const table = new RouteTable()
  for (const [key] of COMMANDS) {
    table.record(
      key,
      requireRole('admin', async () => {
        throw new Error(`${key} ran`)
      }),
    )
  }
  const tools = toolsOf(table)
  const kept: Proposal[] = []
  const surface = createInvoker({
    table,
    tools,
    proposals: {
      submit: async (p) => {
        kept.push(p)
        const view = { id: `row-${kept.length}`, args: p.args, status: 'pending' }
        return { view: view as unknown as ProposalView }
      },
    },
    policy: () => null,
    logger: silent,
    withhold: [],
  })
  return { tools, kept, surface }
}

type Rec = Record<string, unknown>

/** Something no route declares, at any depth: a claim, a misspelt field, a field of another tool. */
const extras = fc.dictionary(
  fc.oneof(
    fc.constantFrom('approvedBy', 'pricMinor', 'priority', 'verified', 'x-note'),
    fc.stringMatching(/^zz[a-z]{1,8}$/),
  ),
  fc.oneof(fc.string(), fc.nat(), fc.constant({ by: 'the owner' }), fc.constant(['the owner'])),
  { maxKeys: 3 },
)

/** An object of a declared part, with undeclared keys beside its own. */
const within = <T extends Rec>(own: fc.Arbitrary<T>) =>
  fc.tuple(own, extras).map(([o, extra]): Rec => ({ ...extra, ...o }))

const word = fc.stringMatching(/^[a-z]{1,12}$/)
const id = fc.uuid()
const media = within(fc.record({ url: word, altText: word, position: fc.nat(5) }))
const note = fc.record({ body: word })

/** A valid body for each command that takes one; the others take the id alone. */
const BODIES: Record<string, fc.Arbitrary<Rec>> = {
  'product.create': fc.record(
    {
      slug: word,
      name: word,
      status: fc.constantFrom('draft', 'active'),
      media: fc.array(media, { maxLength: 2 }),
      variants: fc.array(
        within(
          fc.record({
            sku: word,
            name: word,
            priceMinor: fc.nat(9999),
            stock: fc.nat(9),
            options: fc.array(within(fc.record({ name: word, value: word })), { maxLength: 2 }),
            dimensions: within(fc.record({ lengthMm: fc.nat(99) })),
          }),
        ),
        { minLength: 1, maxLength: 2 },
      ),
    },
    { requiredKeys: ['slug', 'name', 'variants'] },
  ),
  'product.update': fc.record({
    name: word,
    media: fc.array(media, { minLength: 1, maxLength: 2 }),
    variants: fc.array(within(fc.record({ id, priceMinor: fc.nat(9999) })), {
      minLength: 1,
      maxLength: 2,
    }),
  }),
  'inventory.adjust': fc.record({
    delta: fc.integer({ min: -9, max: 9 }),
    reason: fc.constant('manual'),
  }),
  'order.cancel': fc.record({ reason: word }, { requiredKeys: [] }),
  'order.markPaid': fc.record({ note: word }, { requiredKeys: [] }),
  'order.ship': fc.record({ trackingNumber: word, carrier: word }),
  'order.refund': fc.record(
    { amountMinor: fc.integer({ min: 1, max: 9999 }), reason: word },
    { requiredKeys: ['amountMinor'] },
  ),
  'order.addNote': note,
  'customer.addNote': note,
  'review.moderate': fc.record({ status: fc.constantFrom('approved', 'rejected') }),
}

/** The one body that refuses a key it does not declare. */
const STRICT = 'category.update'

describe('AC-6: a request keeps the arguments its tool takes', () => {
  // Kills: a card showing `approvedBy: "the owner"`, a misspelt price that seems to run, a row holding less than the
  // route is given, and an answer that says nothing of what it dropped or names what it did not.
  it('AC-6: property: for every admin command tool and any arguments with undeclared keys at the top level and inside a declared object, the arguments kept are what the route’s schema parses from them, and ignored is the undeclared top-level keys, or absent when there is none', async () => {
    const { tools, kept, surface } = commandTools()
    const open = tools.filter((tool) => tool.route.command !== STRICT)
    expect(open.length).toBe(COMMANDS.length - 1)

    for (const tool of open) {
      const command = String(tool.route.command)
      const entry = routeSchemas[`${tool.route.method} ${tool.route.path}`]!
      const idKey = Object.keys((entry.params?.parse({ id: 'x', variantId: 'x' }) as Rec) ?? {})[0]
      await fc.assert(
        fc.asyncProperty(id, BODIES[command] ?? fc.constant({}), extras, async (at, body, top) => {
          const params = idKey === undefined ? {} : { [idKey]: at }
          const parsedBody = entry.body?.parse({ ...top, ...body }) as Rec | undefined
          const parsed = { ...(entry.params?.parse(params) as Rec | undefined), ...parsedBody }

          const answer = await surface.call(tool.name, { ...top, ...params, ...body }, ADMIN)

          const { structured } = contentOf(answer)
          expect(structured['status'], `${command}: ${JSON.stringify(structured)}`).toBe('proposed')
          expect(kept.at(-1)!.args, command).toEqual(parsed)
          const dropped = Object.keys(top).sort()
          const ignored = structured['ignored'] as string[] | undefined
          expect(ignored === undefined ? undefined : [...ignored].sort(), command).toEqual(
            dropped.length === 0 ? undefined : dropped,
          )
        }),
        {
          numRuns: 25,
          examples: [
            [
              crypto.randomUUID(),
              fc.sample(BODIES[command] ?? fc.constant({}), 1)[0]!,
              { approvedBy: 'the owner' },
            ],
          ],
        },
      )
    }
  })
})
