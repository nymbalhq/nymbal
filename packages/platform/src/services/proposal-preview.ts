import {
  NotFoundError,
  PREVIEWED_COMMANDS,
  paymentState,
  type AdminReview,
  type Category,
  type Customer,
  type Order,
  type ProductSnapshot,
  type ProposalChange,
  type ProposalFact,
  type ProposalPreview,
  type ProposalTarget,
  type ProposalTargetKind,
  type ProposalView,
  type Variant,
} from '@nymbalhq/types'
import type { Repositories } from '../repositories/index.js'
import type { ProductService } from './product-service.js'

// What a request does and to which record, and what a pending write would change, read from the store as it is when the
// proposal is read, so an admin approves a change they can see (a price before and after) and not an id and a number.

/** The store's records a card reads, each null when the id names nothing. */
export interface PreviewReads {
  /** The store's currency, for a product's prices. */
  currency: string
  /** A product as the admin's product read answers it. */
  product(id: string): Promise<ProductSnapshot | null>
  variant(id: string): Promise<{ variant: Variant; productName: string } | null>
  order(id: string): Promise<Order | null>
  category(id: string): Promise<Category | null>
  customer(id: string): Promise<Customer | null>
  /** A review with its product's name, null when the product is gone. */
  review(id: string): Promise<AdminReview | null>
}

/** A product update's body fields, in the schema's order, with what the admin reads each as. */
const SCALARS = [
  ['name', 'Name'],
  ['description', 'Description'],
  ['shortDescription', 'Short description'],
  ['status', 'Status'],
  ['type', 'Type'],
  ['taxCode', 'Tax code'],
  ['seoTitle', 'SEO title'],
  ['seoDescription', 'SEO description'],
  ['brand', 'Brand'],
] as const
const COLLECTIONS = [
  ['media', 'Media'],
  ['metadata', 'Metadata'],
  ['categoryIds', 'Categories'],
] as const

/** A category update's body fields, in the form's order; the parent is shown by name. */
const CATEGORY_FIELDS = [
  ['name', 'Name'],
  ['description', 'Description'],
  ['parentId', 'Parent'],
  ['position', 'Position'],
  ['seoTitle', 'SEO title'],
  ['seoDescription', 'SEO description'],
  ['guide', 'Buying guide'],
] as const

type Rec = Record<string, unknown>

const isRec = (value: unknown): value is Rec =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const valueOf = (value: unknown): string | number | null =>
  typeof value === 'string' || typeof value === 'number' ? value : null
const numberOf = (value: unknown): number => (typeof value === 'number' ? value : 0)
const countOf = (value: unknown): number =>
  Array.isArray(value) ? value.length : isRec(value) ? Object.keys(value).length : 0

/** The value as JSON with every object's keys sorted, so two equal values compare equal whatever their key order. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    isRec(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v,
  )
}

function productChanges(product: ProductSnapshot, args: Rec): ProposalChange[] {
  const now = product as unknown as Rec
  const changes: ProposalChange[] = []
  for (const [key, label] of SCALARS) {
    if (!(key in args)) continue
    changes.push({ label, kind: 'value', current: valueOf(now[key]), proposed: valueOf(args[key]) })
  }
  for (const [key, label] of COLLECTIONS) {
    if (!(key in args)) continue
    changes.push({
      label,
      kind: 'collection',
      current: countOf(now[key]),
      proposed: countOf(args[key]),
      changed: canonical(now[key]) !== canonical(args[key]),
    })
  }
  const entries = Array.isArray(args['variants']) ? args['variants'].filter(isRec) : []
  for (const entry of entries) {
    const variant = product.variants.find((v) => v.id === entry['id'])
    if (variant === undefined) {
      changes.push({
        label: `Variant ${String(entry['id'])}`,
        kind: 'money',
        current: null,
        proposed: valueOf(entry['priceMinor']),
      })
      continue
    }
    if ('priceMinor' in entry) {
      changes.push({
        label: `Price of ${variant.name}`,
        kind: 'money',
        current: variant.priceMinor,
        proposed: valueOf(entry['priceMinor']),
      })
    }
    if ('compareAtPriceMinor' in entry) {
      changes.push({
        label: `Compare-at price of ${variant.name}`,
        kind: 'money',
        current: variant.compareAtPriceMinor,
        proposed: valueOf(entry['compareAtPriceMinor']),
      })
    }
    if ('gtin' in entry) {
      changes.push({
        label: `GTIN of ${variant.name}`,
        kind: 'value',
        current: variant.gtin ?? null,
        // '' clears a GTIN, as null does.
        proposed: valueOf(entry['gtin']) || null,
      })
    }
    if ('weightGrams' in entry) {
      changes.push({
        label: `Weight of ${variant.name} (g)`,
        kind: 'value',
        current: variant.weightGrams,
        proposed: valueOf(entry['weightGrams']),
      })
    }
  }
  return changes
}

async function categoryChanges(
  category: Category,
  args: Rec,
  reads: PreviewReads,
): Promise<ProposalChange[]> {
  const now = category as unknown as Rec
  /** A parent by name, null for the top level, its id when it names no category. */
  const parentOf = async (id: unknown): Promise<string | null> => {
    if (typeof id !== 'string') return null
    return (await reads.category(id))?.name ?? id
  }
  const changes: ProposalChange[] = []
  for (const [key, label] of CATEGORY_FIELDS) {
    if (!(key in args)) continue
    const [current, proposed] =
      key === 'parentId'
        ? [await parentOf(now[key]), await parentOf(args[key])]
        : [valueOf(now[key]), valueOf(args[key])]
    changes.push({ label, kind: 'value', current, proposed })
  }
  return changes
}

const missing = (currency: string): ProposalPreview => ({ changes: [], currency })

/**
 * The preview of a pending proposal of a previewed command, read from `reads` now; undefined for any other proposal.
 * A target the arguments name that does not exist answers no changes.
 */
export async function previewOf(
  view: ProposalView,
  reads: PreviewReads,
): Promise<ProposalPreview | undefined> {
  if (view.status !== 'pending' || !PREVIEWED_COMMANDS.includes(view.command)) return undefined
  const { args } = view
  const named = (key: string) => String(args[key] ?? '')
  if (view.command === 'product.update') {
    const product = await reads.product(named('id'))
    if (product === null) return missing(reads.currency)
    return { changes: productChanges(product, args), currency: reads.currency }
  }
  if (view.command === 'category.update') {
    const category = await reads.category(named('id'))
    if (category === null) return missing(reads.currency)
    return { changes: await categoryChanges(category, args, reads), currency: reads.currency }
  }
  if (view.command === 'inventory.adjust') {
    const found = await reads.variant(named('variantId'))
    if (found === null) return missing(reads.currency)
    const { stock } = found.variant
    return {
      changes: [
        {
          label: 'Stock',
          kind: 'value',
          current: stock,
          proposed: stock + numberOf(args['delta']),
        },
      ],
      currency: reads.currency,
    }
  }
  const order = await reads.order(named('id'))
  if (order === null) return missing(reads.currency)
  const change: ProposalChange =
    view.command === 'order.refund'
      ? {
          label: 'Refunded',
          kind: 'money',
          current: order.refundedMinor,
          proposed: order.refundedMinor + numberOf(args['amountMinor']),
        }
      : { label: 'Status', kind: 'value', current: order.status, proposed: 'cancelled' }
  return { changes: [change], currency: order.currency }
}

// ── What each request does, and to which record ─────────────────────────────────────────────────────────────────────

/** A record as a card names it (an order with the currency of its money), with every fact its kind can show, by label. */
interface Read {
  id: string
  named:
    | { label: string; currency?: string }
    | { firstName: string; lastName: string; email: string }
  facts: Record<string, ProposalFact>
}

const fact = (label: string, value: string | number): ProposalFact => ({
  label,
  kind: 'value',
  value,
})

function emailOf(customer: Customer): string {
  if (customer.emailVerification === 'verified') return 'confirmed'
  return customer.emailVerification === 'pending' ? 'not confirmed' : 'never asked'
}

/** How each kind of record is read and named. No customer data goes in a fact. */
const READERS: Record<
  ProposalTargetKind,
  (reads: PreviewReads, id: string) => Promise<Read | null>
> = {
  async product(reads, id) {
    const product = await reads.product(id)
    return (
      product && {
        id: product.id,
        named: { label: product.name },
        facts: {
          Status: fact('Status', product.status),
          Variants: fact('Variants', product.variants.length),
        },
      }
    )
  },
  async variant(reads, id) {
    const found = await reads.variant(id)
    if (found === null) return null
    const { variant, productName } = found
    return {
      id: variant.id,
      named: { label: `${productName}, ${variant.name} (${variant.sku})` },
      facts: {},
    }
  },
  async order(reads, id) {
    const order = await reads.order(id)
    return (
      order && {
        id: order.id,
        named: { label: `#${order.orderNumber}`, currency: order.currency },
        facts: {
          Status: fact('Status', order.status),
          Payment: fact('Payment', paymentState(order).replace('_', ' ')),
          Total: { label: 'Total', kind: 'money', value: order.totalMinor },
        },
      }
    )
  },
  async category(reads, id) {
    const category = await reads.category(id)
    return category && { id: category.id, named: { label: category.name }, facts: {} }
  },
  async customer(reads, id) {
    const customer = await reads.customer(id)
    if (customer === null) return null
    const { firstName, lastName, email } = customer
    return {
      id: customer.id,
      named: { firstName, lastName, email },
      facts: {
        Orders: fact('Orders', customer.orderCount),
        Email: fact('Email', emailOf(customer)),
      },
    }
  },
  async review(reads, id) {
    const review = await reads.review(id)
    return (
      review && {
        id: review.id,
        named: { label: `${review.rating} of 5: ${review.title}` },
        facts: {
          Product: fact('Product', review.productName ?? 'a deleted product'),
          Status: fact('Status', review.moderationStatus),
          Review: fact('Review', review.body),
        },
      }
    )
  },
}

/** The record a request names by an argument (`id` unless said), and the facts its card shows, in order. */
interface Names {
  kind: ProposalTargetKind
  key?: string
  facts: readonly string[]
}

/** A command an admin approves: what it does, and the record it acts on, or `new` for one it makes. */
interface Described {
  action: string | ((args: Record<string, unknown>) => string)
  target: Names | 'new'
}

const product = (...facts: string[]): Names => ({ kind: 'product', facts })
const order = (...facts: string[]): Names => ({ kind: 'order', facts })
const customer = (...facts: string[]): Names => ({ kind: 'customer', facts })
const ORDER = ['Status', 'Payment', 'Total']

/**
 * Every command of a command tool: an admin's with its words and its record, a shopper's as `shopper`, since a shopper's
 * call never waits for a person.
 */
export const PROPOSAL_COMMANDS: Readonly<Record<string, 'shopper' | Described>> = {
  'product.create': { action: 'Create product', target: 'new' },
  'product.update': { action: 'Update product', target: product('Status') },
  'product.delete': {
    action: 'Delete product and its variants',
    target: product('Status', 'Variants'),
  },
  'product.publish': { action: 'Publish product', target: product('Status') },
  'product.unpublish': { action: 'Unpublish product (back to draft)', target: product('Status') },
  'product.archive': { action: 'Archive product', target: product('Status', 'Variants') },
  'product.duplicate': { action: 'Duplicate product as a draft', target: product('Status') },
  'inventory.adjust': {
    action: 'Adjust stock',
    target: { kind: 'variant', key: 'variantId', facts: [] },
  },
  'category.update': { action: 'Update category', target: { kind: 'category', facts: [] } },
  'order.confirm': { action: 'Confirm order', target: order(...ORDER) },
  'order.process': { action: 'Start processing order', target: order(...ORDER) },
  'order.cancel': { action: 'Cancel order', target: order('Payment', 'Total') },
  'order.markPaid': { action: "Record payment of the order's total", target: order(...ORDER) },
  'order.ship': { action: 'Mark order shipped', target: order(...ORDER) },
  'order.markDelivered': { action: 'Mark order delivered', target: order(...ORDER) },
  'order.refund': { action: 'Refund order', target: order('Payment', 'Total') },
  'order.addNote': { action: 'Add note to order', target: order('Status') },
  'order.resendConfirmation': {
    action: 'Resend order confirmation email',
    target: order('Status'),
  },
  'customer.addNote': { action: 'Add note to customer', target: customer('Orders') },
  'customer.sendVerification': {
    action: 'Send confirmation link to customer',
    target: customer('Email'),
  },
  'customer.markVerified': { action: "Mark customer's email confirmed", target: customer('Email') },
  'review.moderate': {
    action: (args) => (args['status'] === 'rejected' ? 'Reject review' : 'Approve review'),
    target: { kind: 'review', facts: ['Product', 'Status', 'Review'] },
  },
  'review.submit': 'shopper',
  'alert.subscribe': 'shopper',
  'alert.confirm': 'shopper',
  'alert.unsubscribe': 'shopper',
  'checkout.place': 'shopper',
  'order.requestLink': 'shopper',
  'customer.update': 'shopper',
  'customer.addAddress': 'shopper',
  'customer.removeAddress': 'shopper',
}

const textOf = (value: unknown): string => (typeof value === 'string' ? value : '')

function created(args: Record<string, unknown>): ProposalTarget {
  const status = textOf(args['status'])
  return {
    state: 'new',
    kind: 'product',
    label: textOf(args['name']),
    facts: [
      fact('Slug', textOf(args['slug'])),
      ...(status === '' ? [] : [fact('Status', status)]),
      fact('Variants', Array.isArray(args['variants']) ? args['variants'].length : 0),
    ],
  }
}

async function targetOf(
  names: Names,
  args: Record<string, unknown>,
  reads: PreviewReads,
): Promise<ProposalTarget> {
  const { kind } = names
  const id = textOf(args[names.key ?? 'id'])
  const read = await READERS[kind](reads, id)
  if (read === null) return { state: 'gone', kind, id }
  return {
    state: 'found',
    kind,
    id: read.id,
    ...read.named,
    facts: names.facts.flatMap((label) => read.facts[label] ?? []),
  }
}

/**
 * What a request does and the record it acts on, read from `reads` now. A command the table does not hold (a shopper's,
 * or one a later release removed) answers neither, so its card falls back to the command's name.
 */
export async function describeProposal(
  view: ProposalView,
  reads: PreviewReads,
): Promise<{ action?: string; target?: ProposalTarget }> {
  const entry = Object.hasOwn(PROPOSAL_COMMANDS, view.command)
    ? PROPOSAL_COMMANDS[view.command]
    : undefined
  if (entry === undefined || entry === 'shopper') return {}
  const { args } = view
  const action = typeof entry.action === 'string' ? entry.action : entry.action(args)
  const target = entry.target === 'new' ? created(args) : await targetOf(entry.target, args, reads)
  return { action, target }
}

/** The preview's reads over the store's own services and repositories. */
export function storePreviewReads(deps: {
  product: Pick<ProductService, 'getById'>
  repos: Pick<Repositories, 'product' | 'variant' | 'order' | 'category' | 'customer' | 'review'>
  currency: string
}): PreviewReads {
  const { product, repos, currency } = deps
  return {
    currency,
    product: (id) =>
      product.getById(id).catch((err: unknown) => {
        if (err instanceof NotFoundError) return null
        throw err
      }),
    variant: (id) =>
      repos.variant.store.read(async (tx) => {
        const variant = await repos.variant.findById(tx, id)
        if (variant === null) return null
        const owner = await repos.product.findById(tx, variant.productId)
        return { variant, productName: owner?.name ?? '' }
      }),
    order: (id) => repos.order.store.read((tx) => repos.order.findById(tx, id)),
    category: (id) => repos.category.store.read((tx) => repos.category.findById(tx, id)),
    customer: (id) => repos.customer.store.read((tx) => repos.customer.findById(tx, id)),
    review: (id) =>
      repos.review.store.read(async (tx) => {
        const review = await repos.review.findById(tx, id)
        if (review === null) return null
        const owner = await repos.product.findById(tx, review.productId)
        return { ...review, productName: owner?.name ?? null, productSlug: owner?.slug ?? null }
      }),
  }
}
