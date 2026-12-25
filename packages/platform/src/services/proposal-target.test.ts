import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  type AdminReview,
  type Category,
  type Customer,
  type Order,
  type ProductSnapshot,
  type ProposalFact,
  type ProposalTargetKind,
  type ProposalView,
  type ToolDefinition,
  type Variant,
} from '@nymbalhq/types'
import { toolsOf } from '../mcp/registry.js'
import { RouteTable } from '../mcp/route-table.js'
import { routeSchemas } from '../routes/schemas.js'
import { describeProposal, PROPOSAL_COMMANDS, type PreviewReads } from './proposal-preview.js'

// An admin approves an agent's request from its card, so the card says in words what the request does and names the
// record it does it to, with a few facts to recognise it by, all read from the store now. The words, the labels and the
// facts below are written out command by command: a card that names another record, or shows another record's status, is
// an approval of something the admin never saw.

// ── The records an agent's request may name ─────────────────────────────────────────────────────────────────────────

interface Records {
  product: ProductSnapshot
  variant: { variant: Variant; productName: string }
  order: Order
  category: Category
  customer: Customer
  review: AdminReview
}

const AT = '2026-11-01T00:00:00.000Z'
const text = fc.stringMatching(/^[A-Za-z][A-Za-z0-9 ]{0,18}[a-z]$/)
const idOf = (prefix: string) => fc.uuid().map((id) => `${prefix}_${id}`)

const variantArb: fc.Arbitrary<Variant> = fc
  .record({ id: idOf('var'), sku: text, name: text, stock: fc.nat(1000) })
  .map((v) => ({
    ...v,
    productId: 'prod_of_variant',
    priceMinor: 1000,
    compareAtPriceMinor: null,
    weightGrams: null,
    dimensions: null,
    lowStockThreshold: 0,
    options: [],
    status: 'active' as const,
    createdAt: AT,
    updatedAt: AT,
  }))

const recordsArb: fc.Arbitrary<Records> = fc.record({
  product: fc
    .record({
      id: idOf('prod'),
      name: text,
      status: fc.constantFrom('draft', 'active', 'archived'),
      variants: fc.array(variantArb, { maxLength: 4 }),
    })
    .map(
      (p): ProductSnapshot => ({
        ...p,
        slug: `slug-of-${p.id}`,
        description: '',
        shortDescription: '',
        type: 'simple',
        seoTitle: '',
        seoDescription: '',
        media: [],
        metadata: {},
        categoryIds: [],
        createdAt: AT,
        updatedAt: AT,
      }),
    ),
  variant: fc.record({ variant: variantArb, productName: text }),
  order: fc
    .record({
      id: idOf('ord'),
      orderNumber: fc.nat(999_999).map((n) => `NYM-${n}`),
      status: fc.constantFrom(
        'pending',
        'confirmed',
        'processing',
        'shipped',
        'delivered',
        'cancelled',
      ),
      currency: fc.constantFrom('GBP', 'EUR', 'JPY'),
      totalMinor: fc.integer({ min: 1, max: 1_000_000 }),
      money: fc.constantFrom('unpaid', 'paid', 'partially refunded', 'refunded'),
    })
    .map(({ money, ...o }) => {
      const captured = money === 'unpaid' ? 0 : o.totalMinor + 1
      const refunded = money === 'refunded' ? captured : money === 'partially refunded' ? 1 : 0
      return {
        ...o,
        email: 'buyer-of-the-order@shop.test',
        capturedMinor: captured,
        refundedMinor: refunded,
      } as Order
    }),
  category: fc.record({ id: idOf('cat'), name: text }).map(
    (c): Category => ({
      ...c,
      parentId: null,
      slug: 'category',
      description: '',
      seoTitle: '',
      seoDescription: '',
      guide: '',
      position: 0,
      createdAt: AT,
    }),
  ),
  customer: fc
    .record({
      id: idOf('cus'),
      firstName: text,
      lastName: text,
      email: fc.uuid().map((id) => `${id}@shop.test`),
      orderCount: fc.nat(50),
      emailVerification: fc.constantFrom('pending' as const, 'verified' as const, undefined),
    })
    .map(
      ({ emailVerification, ...c }): Customer => ({
        ...c,
        phone: '',
        addresses: [],
        totalSpentMinor: 0,
        metadata: {},
        roles: ['customer'],
        requiresPasswordReset: false,
        ...(emailVerification !== undefined && { emailVerification }),
        createdAt: AT,
        updatedAt: AT,
      }),
    ),
  review: fc
    .record({
      id: idOf('rev'),
      rating: fc.integer({ min: 1, max: 5 }),
      title: text,
      body: fc.string({ unit: 'grapheme', maxLength: 2000 }),
      moderationStatus: fc.constantFrom('pending', 'approved', 'rejected'),
      productName: fc.option(text, { nil: null }),
    })
    .map(
      (r): AdminReview => ({
        ...r,
        productId: 'prod_reviewed',
        productSlug: r.productName === null ? null : 'reviewed',
        customerId: null,
        orderId: null,
        submittedAt: AT,
        moderatedAt: null,
        moderatedBy: null,
      }),
    ),
})

/** A store holding exactly these records, each found by its id alone; it is never asked for what is not a string. */
function readsOf(records: Partial<Records>): PreviewReads {
  const only =
    <T>(record: T | undefined, id: (record: T) => string) =>
    async (key: string): Promise<T | null> => {
      if (typeof key !== 'string') throw new TypeError(`read by ${typeof key}`)
      return record !== undefined && id(record) === key ? record : null
    }
  return {
    currency: 'USD',
    product: only(records.product, (r) => r.id),
    variant: only(records.variant, (r) => r.variant.id),
    order: only(records.order, (r) => r.id),
    category: only(records.category, (r) => r.id),
    customer: only(records.customer, (r) => r.id),
    review: only(records.review, (r) => r.id),
  }
}

// ── What each card says ─────────────────────────────────────────────────────────────────────────────────────────────

const value = (label: string, v: string | number): ProposalFact => ({
  label,
  kind: 'value',
  value: v,
})

const productFacts = {
  status: (r: Records) => value('Status', r.product.status),
  variants: (r: Records) => value('Variants', r.product.variants.length),
}
const orderFacts = {
  status: (r: Records) => value('Status', r.order.status),
  payment: (r: Records) => {
    const { capturedMinor: captured, refundedMinor: refunded } = r.order
    const paid = refunded === 0 ? 'paid' : refunded < captured ? 'partially refunded' : 'refunded'
    return value('Payment', captured === 0 ? 'unpaid' : paid)
  },
  total: (r: Records): ProposalFact => ({
    label: 'Total',
    kind: 'money',
    value: r.order.totalMinor,
  }),
}
const emailFact = (r: Records) =>
  value(
    'Email',
    r.customer.emailVerification === 'verified'
      ? 'confirmed'
      : r.customer.emailVerification === 'pending'
        ? 'not confirmed'
        : 'never asked',
  )

type Fact = (r: Records) => ProposalFact
interface Card {
  action: string
  kind: ProposalTargetKind
  /** Arguments beside the id. */
  args?: Record<string, unknown>
  facts: Fact[]
}

const { status: pStatus, variants: pVariants } = productFacts
const { status: oStatus, payment, total } = orderFacts

/** Every command whose request names a record, with the words and the facts its card shows. */
const CARDS: Record<string, Card> = {
  'product.update': { action: 'Update product', kind: 'product', facts: [pStatus] },
  'product.delete': {
    action: 'Delete product and its variants',
    kind: 'product',
    facts: [pStatus, pVariants],
  },
  'product.publish': { action: 'Publish product', kind: 'product', facts: [pStatus] },
  'product.unpublish': {
    action: 'Unpublish product (back to draft)',
    kind: 'product',
    facts: [pStatus],
  },
  'product.archive': { action: 'Archive product', kind: 'product', facts: [pStatus, pVariants] },
  'product.duplicate': {
    action: 'Duplicate product as a draft',
    kind: 'product',
    facts: [pStatus],
  },
  'inventory.adjust': { action: 'Adjust stock', kind: 'variant', args: { delta: 3 }, facts: [] },
  'category.update': { action: 'Update category', kind: 'category', facts: [] },
  'order.confirm': { action: 'Confirm order', kind: 'order', facts: [oStatus, payment, total] },
  'order.process': {
    action: 'Start processing order',
    kind: 'order',
    facts: [oStatus, payment, total],
  },
  'order.cancel': { action: 'Cancel order', kind: 'order', facts: [payment, total] },
  'order.markPaid': {
    action: "Record payment of the order's total",
    kind: 'order',
    facts: [oStatus, payment, total],
  },
  'order.ship': { action: 'Mark order shipped', kind: 'order', facts: [oStatus, payment, total] },
  'order.markDelivered': {
    action: 'Mark order delivered',
    kind: 'order',
    facts: [oStatus, payment, total],
  },
  'order.refund': {
    action: 'Refund order',
    kind: 'order',
    args: { amountMinor: 1 },
    facts: [payment, total],
  },
  'order.addNote': {
    action: 'Add note to order',
    kind: 'order',
    args: { body: 'A note' },
    facts: [oStatus],
  },
  'order.resendConfirmation': {
    action: 'Resend order confirmation email',
    kind: 'order',
    facts: [oStatus],
  },
  'customer.addNote': {
    action: 'Add note to customer',
    kind: 'customer',
    args: { body: 'A note' },
    facts: [(r) => value('Orders', r.customer.orderCount)],
  },
  'customer.sendVerification': {
    action: 'Send confirmation link to customer',
    kind: 'customer',
    facts: [emailFact],
  },
  'customer.markVerified': {
    action: "Mark customer's email confirmed",
    kind: 'customer',
    facts: [emailFact],
  },
  'review.moderate': {
    action: 'Approve review',
    kind: 'review',
    args: { status: 'approved' },
    facts: [
      (r) => value('Product', r.review.productName ?? 'a deleted product'),
      (r) => value('Status', r.review.moderationStatus),
      (r) => value('Review', r.review.body),
    ],
  },
}

const idKeyOf = (command: string) => (command === 'inventory.adjust' ? 'variantId' : 'id')
/** The id each kind of record is found by, and how a target names it: a customer by name and email under their own keys,
 *  any other by one label. */
const RECORDS: Record<
  string,
  { id: (r: Records) => string; named: (r: Records) => Record<string, string> }
> = {
  product: { id: (r) => r.product.id, named: (r) => ({ label: r.product.name }) },
  variant: {
    id: (r) => r.variant.variant.id,
    named: ({ variant: { variant, productName } }) => ({
      label: `${productName}, ${variant.name} (${variant.sku})`,
    }),
  },
  order: { id: (r) => r.order.id, named: (r) => ({ label: `#${r.order.orderNumber}` }) },
  category: { id: (r) => r.category.id, named: (r) => ({ label: r.category.name }) },
  customer: {
    id: (r) => r.customer.id,
    named: ({ customer: { firstName, lastName, email } }) => ({ firstName, lastName, email }),
  },
  review: {
    id: (r) => r.review.id,
    named: (r) => ({ label: `${r.review.rating} of 5: ${r.review.title}` }),
  },
}

const statusArb = fc.constantFrom<ProposalView['status']>(
  'pending',
  'approved',
  'rejected',
  'applied',
  'failed',
)

function viewOf(
  command: string,
  args: Record<string, unknown>,
  status: ProposalView['status'] = 'pending',
): ProposalView {
  return {
    id: 'prop_1',
    tool: 'tool',
    title: 'title',
    command,
    args,
    handles: [],
    idempotencyKey: null,
    status,
    proposer: { userId: null, agent: { name: 'agent' } },
    correlationId: 'corr',
    createdAt: AT,
  }
}

// ── AC-1 ────────────────────────────────────────────────────────────────────────────────────────────────────────────

describe('AC-1: every command an agent can ask for has its words', () => {
  // Every route the store has, as its tools: Stryker's sandbox, where this file runs too, holds no store to attach.
  const table = new RouteTable()
  for (const key of Object.keys(routeSchemas)) {
    table.record(key, async () => {
      throw new Error(`${key} ran`)
    })
  }
  const tools = toolsOf(table).filter((tool) => tool.kind === 'command')

  // Kills: a new command whose card is an id, and an entry left behind for a command no tool runs.
  it('AC-1: the commands described are exactly those of the store’s command tools: each under /api/admin/ with an action and a target rule, every other a shopper’s', () => {
    const commands = (of: ToolDefinition[]) =>
      [...new Set(of.map((tool) => String(tool.route.command)))].sort()
    const admin = commands(tools.filter((tool) => tool.route.path.startsWith('/api/admin/')))
    const entries = Object.entries<'shopper' | { action: unknown; target: unknown }>(
      PROPOSAL_COMMANDS,
    )

    expect(entries.map(([command]) => command).sort()).toEqual(commands(tools))
    expect(
      entries
        .filter(([, entry]) => entry !== 'shopper')
        .map(([command]) => command)
        .sort(),
    ).toEqual(admin)
    expect(
      entries.flatMap(([command, entry]) =>
        entry === 'shopper' || (entry.action !== undefined && entry.target !== undefined)
          ? []
          : [command],
      ),
    ).toEqual([])
    // The cards this file writes out are every admin command that names a record.
    expect(Object.keys(CARDS).sort()).toEqual(admin.filter((c) => c !== 'product.create'))
  })
})

// ── AC-2 ────────────────────────────────────────────────────────────────────────────────────────────────────────────

describe('AC-2: a request names the record it acts on, as the store holds it now', () => {
  // Kills: a card naming another record, a fact read from the arguments or made up, a decided row that names nothing.
  it('AC-2: property: for every command that names a record and any record, at any status, the target is found under that record’s id, named by the table and with exactly the table’s facts, an order’s money in the order’s currency', async () => {
    await fc.assert(
      fc.asyncProperty(recordsArb, statusArb, async (records, status) => {
        const reads = readsOf(records)
        for (const [command, card] of Object.entries(CARDS)) {
          const id = RECORDS[card.kind]!.id(records)
          const args = { ...card.args, [idKeyOf(command)]: id }

          const { action, target } = await describeProposal(viewOf(command, args, status), reads)

          expect(action, command).toBe(card.action)
          const facts = card.facts.map((fact) => fact(records))
          const named = RECORDS[card.kind]!.named(records)
          expect(target, command).toMatchObject({
            state: 'found',
            kind: card.kind,
            id,
            facts,
            ...named,
            ...(facts.some((f) => f.kind === 'money') && { currency: records.order.currency }),
          })
          expect('label' in target!, `${command} carries a label`).toBe('label' in named)
        }
      }),
      { numRuns: 60 },
    )
  })

  // Kills: one malformed or outdated row that throws, so the page it is listed on answers an error.
  it('AC-2: property: an id that names nothing is gone under the id sent; no arguments, or an id that is not text, is gone under an empty id; none of them throws', async () => {
    const notText = fc.oneof(
      fc.constantFrom(null, true, 0),
      fc.integer(),
      fc.array(fc.string(), { maxLength: 2 }),
      fc.dictionary(fc.constantFrom('id', 'toString', 'a'), fc.string()),
    )
    await fc.assert(
      fc.asyncProperty(
        recordsArb,
        fc.uuid(),
        notText,
        statusArb,
        async (records, unknown, bad, status) => {
          const reads = readsOf(records)
          for (const [command, { kind }] of Object.entries(CARDS)) {
            const key = idKeyOf(command)
            const targetOf = async (args: Record<string, unknown>) =>
              (await describeProposal(viewOf(command, args, status), reads)).target

            expect(await targetOf({ [key]: unknown }), command).toEqual({
              state: 'gone',
              kind,
              id: unknown,
            })
            for (const args of [{}, { [key]: bad }]) {
              expect(await targetOf(args), `${command} ${JSON.stringify(args)}`).toEqual({
                state: 'gone',
                kind,
                id: '',
              })
            }
          }
        },
      ),
      { numRuns: 40 },
    )
  })

  // Kills: a table looked up without asking whether the command is its own: a removed command's row, or one named as a
  // property every object has, breaks the list.
  it('AC-2: a command that is not in the table, and a shopper’s, has no action and no target, where the same arguments under a listed one have both', async () => {
    const [records] = fc.sample(recordsArb, 1) as [Records]
    const reads = readsOf(records)
    const args = { id: records.product.id }
    const described = async (command: string) =>
      Object.keys(await describeProposal(viewOf(command, args, 'applied'), reads)).sort()
    const shoppers = Object.keys(PROPOSAL_COMMANDS).filter(
      (command) => PROPOSAL_COMMANDS[command] === 'shopper',
    )

    expect(await described('product.publish')).toEqual(['action', 'target'])
    expect(shoppers.length).toBe(9)
    for (const command of [...shoppers, 'product.removed', 'constructor', 'toString', '']) {
      expect(await describeProposal(viewOf(command, args), reads), command).toEqual({})
    }
  })
})

// ── AC-3 ────────────────────────────────────────────────────────────────────────────────────────────────────────────

describe('AC-3: a new product and a review say what is asked', () => {
  /** A store no request may read. */
  const untouched = (): { reads: PreviewReads; asked: string[] } => {
    const asked: string[] = []
    const refuse = (kind: string) => async () => {
      asked.push(kind)
      return null
    }
    return {
      asked,
      reads: {
        currency: 'GBP',
        product: refuse('product'),
        variant: refuse('variant'),
        order: refuse('order'),
        category: refuse('category'),
        customer: refuse('customer'),
        review: refuse('review'),
      },
    }
  }

  // Kills: a create card that looks its product up and says it is not in the store.
  it('AC-3: property: product.create is new under the name sent, with its slug, its status when one is sent and its number of variants, and reads nothing', async () => {
    await fc.assert(
      fc.asyncProperty(
        text,
        fc.option(fc.constantFrom('draft', 'active', 'archived'), { nil: undefined }),
        fc.nat(4),
        async (name, status, n) => {
          const { reads, asked } = untouched()
          const slug = name.toLowerCase().replaceAll(' ', '-')
          const variants = Array.from({ length: n }, (_, i) => ({ sku: `S-${i}`, name: `V${i}` }))

          const { action, target } = await describeProposal(
            viewOf('product.create', {
              slug,
              name,
              ...(status !== undefined && { status }),
              variants,
            }),
            reads,
          )

          expect(action).toBe('Create product')
          expect(target).toEqual({
            state: 'new',
            kind: 'product',
            label: name,
            facts: [
              value('Slug', slug),
              ...(status === undefined ? [] : [value('Status', status)]),
              value('Variants', variants.length),
            ],
          })
          expect(asked).toEqual([])
        },
      ),
      { numRuns: 40 },
    )
  })

  // Kills: a rejection headed Approve, and a review whose product is gone shown as gone itself.
  it('AC-3: property: review.moderate is headed by the status sent, Approve review or Reject review, whatever the review’s own; a review of a deleted product is found and says so', async () => {
    await fc.assert(
      fc.asyncProperty(
        recordsArb,
        fc.constantFrom('approved', 'rejected'),
        async (records, sent) => {
          const orphan: AdminReview = { ...records.review, productName: null, productSlug: null }

          const { action, target } = await describeProposal(
            viewOf('review.moderate', { id: orphan.id, status: sent }),
            readsOf({ review: orphan }),
          )

          expect(action).toBe(sent === 'approved' ? 'Approve review' : 'Reject review')
          expect(target).toMatchObject({
            state: 'found',
            id: orphan.id,
            label: `${orphan.rating} of 5: ${orphan.title}`,
          })
          expect(target?.state === 'found' && target.facts.slice(0, 2)).toEqual([
            value('Product', 'a deleted product'),
            value('Status', orphan.moderationStatus),
          ])
        },
      ),
      { numRuns: 40 },
    )
  })
})
