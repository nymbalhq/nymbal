import { fireEvent, screen, waitFor } from '@testing-library/react'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  PREVIEWED_COMMANDS,
  type ProposalFact,
  type ProposalStatus,
  type ProposalTarget,
  type ProposalView,
} from '@nymbalhq/types'
import { AssistantProposalCard } from '@/components/assistant/AssistantProposalCard'
import { formatMoney } from '@/lib/money'
import { renderWithProviders } from '@/tests/render'
import { ProposalCard } from './ProposalCard'

// The Inbox's card and Ask's card of an agent's request say in words what it does and to which record: the words and
// the record come with the request, so a page of cards reads nothing for them. The API is faked at fetch and counts the
// reads; the cards and their hooks are the real ones.

const AT = '2026-12-01T10:00:00.000Z'
const CARDS = ['inbox', 'assistant'] as const
type Card = (typeof CARDS)[number]

const value = (label: string, v: string | number): ProposalFact => ({
  label,
  kind: 'value',
  value: v,
})
const total = (minor: number): ProposalFact => ({ label: 'Total', kind: 'money', value: minor })

const product = (...facts: ProposalFact[]): ProposalTarget => ({
  state: 'found',
  kind: 'product',
  id: 'prod-1',
  label: 'Ceramic Mug',
  facts: [value('Status', 'active'), ...facts],
})
const order = (...facts: ProposalFact[]): ProposalTarget => ({
  state: 'found',
  kind: 'order',
  id: 'ord-1',
  label: '#NYM-1042',
  facts,
  currency: 'EUR',
})
const ORDER_FACTS = [value('Status', 'pending'), value('Payment', 'unpaid'), total(8400)]
const customer = (fact: ProposalFact): ProposalTarget => ({
  state: 'found',
  kind: 'customer',
  id: 'cus-1',
  firstName: 'Maren',
  lastName: 'Holt',
  email: 'maren.holt@shop.test',
  facts: [fact],
})

/** Every command an agent can ask an admin for, with the words and the record its request carries. */
const REQUESTS: Record<string, { action: string; target: ProposalTarget }> = {
  'product.create': {
    action: 'Create product',
    target: {
      state: 'new',
      kind: 'product',
      label: 'Linen Apron',
      facts: [value('Slug', 'linen-apron'), value('Variants', 2)],
    },
  },
  'product.update': { action: 'Update product', target: product() },
  'product.delete': {
    action: 'Delete product and its variants',
    target: product(value('Variants', 3)),
  },
  'product.publish': { action: 'Publish product', target: product() },
  'product.unpublish': { action: 'Unpublish product (back to draft)', target: product() },
  'product.archive': { action: 'Archive product', target: product(value('Variants', 3)) },
  'product.duplicate': { action: 'Duplicate product as a draft', target: product() },
  'inventory.adjust': {
    action: 'Adjust stock',
    target: {
      state: 'found',
      kind: 'variant',
      id: 'var-1',
      label: 'Ceramic Mug, Large (MUG-L)',
      facts: [],
    },
  },
  'category.update': {
    action: 'Update category',
    target: { state: 'found', kind: 'category', id: 'cat-1', label: 'Cups', facts: [] },
  },
  'order.confirm': { action: 'Confirm order', target: order(...ORDER_FACTS) },
  'order.process': { action: 'Start processing order', target: order(...ORDER_FACTS) },
  'order.cancel': {
    action: 'Cancel order',
    target: order(value('Payment', 'unpaid'), total(8400)),
  },
  'order.markPaid': {
    action: "Record payment of the order's total",
    target: order(...ORDER_FACTS),
  },
  'order.ship': { action: 'Mark order shipped', target: order(...ORDER_FACTS) },
  'order.markDelivered': { action: 'Mark order delivered', target: order(...ORDER_FACTS) },
  'order.refund': { action: 'Refund order', target: order(value('Payment', 'paid'), total(8400)) },
  'order.addNote': { action: 'Add note to order', target: order(value('Status', 'pending')) },
  'order.resendConfirmation': {
    action: 'Resend order confirmation email',
    target: order(value('Status', 'pending')),
  },
  'customer.addNote': { action: 'Add note to customer', target: customer(value('Orders', 4)) },
  'customer.sendVerification': {
    action: 'Send confirmation link to customer',
    target: customer(value('Email', 'not confirmed')),
  },
  'customer.markVerified': {
    action: "Mark customer's email confirmed",
    target: customer(value('Email', 'never asked')),
  },
  'review.moderate': {
    action: 'Reject review',
    target: {
      state: 'found',
      kind: 'review',
      id: 'rev-1',
      label: '4 of 5: Holds its heat',
      facts: [
        value('Product', 'a deleted product'),
        value('Status', 'pending'),
        value('Review', 'A good mug.'),
      ],
    },
  },
}

function request(
  command: string,
  over: Partial<ProposalView> = {},
  id = `p-${command.replace('.', '-')}`,
): ProposalView {
  return {
    id,
    tool: `admin_tool_of_${command.replace('.', '_')}`,
    title: command,
    command,
    args: { id: 'sent-id', remark: `asked by ${command}` },
    handles: [],
    idempotencyKey: null,
    status: 'pending',
    proposer: { userId: 'admin-1', agent: { name: 'claude-ai' } },
    correlationId: `${id}-turn`,
    createdAt: AT,
    ...REQUESTS[command],
    ...over,
  }
}

/** Serves each request alone, a previewed one with a change; answers the ids read, in order. */
function fakeApi(views: ProposalView[]): string[] {
  const reads: string[] = []
  vi.stubGlobal('fetch', async (input: string | URL | Request) => {
    const url = new URL(String(input instanceof Request ? input.url : input), 'http://localhost/')
    const id = /^\/api\/admin\/proposals\/([^/]+)$/.exec(url.pathname)?.[1]
    const view = views.find((v) => v.id === id)
    if (view === undefined) {
      return new Response(
        JSON.stringify({ error: { code: 'not_mocked', message: url.pathname } }),
        {
          status: 404,
        },
      )
    }
    reads.push(view.id)
    const preview = {
      changes: [{ label: 'Stock', kind: 'value', current: 5, proposed: 7 }],
      currency: 'GBP',
    }
    return new Response(JSON.stringify({ data: { ...view, preview } }), { status: 200 })
  })
  return reads
}

afterEach(() => {
  vi.unstubAllGlobals()
})

const renderCards = (card: Card, views: ProposalView[]) =>
  renderWithProviders(
    <div>
      {views.map((view) =>
        card === 'inbox' ? (
          <ProposalCard key={view.id} proposal={view} me="admin-1" onReject={() => undefined} />
        ) : (
          <AssistantProposalCard key={view.id} proposal={view} />
        ),
      )}
    </div>,
  )

const norm = (s: string) => s.replace(/\s+/g, ' ').trim()
const text = (el: Element) => norm(el.textContent ?? '')
const part = (card: Card, name: 'action' | 'target', id: string) =>
  screen.getByTestId(`admin-${card}-${name}-${id}`)
const rowOf = (card: Card, id: string) =>
  screen.getByTestId(card === 'inbox' ? `admin-inbox-row-${id}` : `admin-assistant-proposal-${id}`)
/** The facts a card shows, without what separates one from the next. */
const factsOf = (card: Card, id: string) =>
  screen
    .queryAllByTestId(`admin-${card}-fact-${id}`)
    .map((el) => text(el).replace(/^·\s*|\s*·$/g, ''))
const buttonOf = (card: Card, verb: 'approve' | 'reject', id: string) =>
  screen.getByTestId<HTMLButtonElement>(`admin-${card}-${verb}-${id}`)
/** Every read that is due has been sent and answered. */
const settled = (reads: string[], expected: number) =>
  waitFor(() => expect(reads.length).toBeGreaterThanOrEqual(expected))

/** What the card must show of a record, beside its facts. */
function namesOf(target: ProposalTarget): string[] {
  if (target.state === 'gone') return ['No longer in the store', target.kind, target.id]
  if (target.state === 'new') return ['New product', target.label]
  return target.kind === 'customer'
    ? [target.firstName!, target.lastName!, target.email!]
    : [target.label!]
}
const factText = (fact: ProposalFact, currency: string) =>
  norm(
    `${fact.label}: ${fact.kind === 'money' ? formatMoney(Number(fact.value), currency) : fact.value}`,
  )

describe('AC-8: a card says what the request does and to which record', () => {
  for (const card of CARDS) {
    // Kills: a card headed by a command and an id, one of the two cards showing less than the other, a total in the
    // store's currency, and a read of its own for every card on the page.
    it(`AC-8: the ${card} card of each of the 22 commands is headed by its words above the command’s name, names its record and shows each fact, money in the order’s currency, with the arguments still listed; only the previewed commands’ cards read anything`, async () => {
      const views = Object.keys(REQUESTS).map((command) => request(command))
      const reads = fakeApi(views)

      renderCards(card, views)
      await settled(reads, PREVIEWED_COMMANDS.length)

      expect(views.length).toBe(22)
      for (const { id, command, action, target, args } of views) {
        const heading = part(card, 'action', id)
        const row = rowOf(card, id)
        expect(text(heading), command).toBe(action)
        expect(text(row).indexOf(action!), command).toBeLessThan(text(row).indexOf(command))
        expect(text(row), command).toContain(command)
        const named = text(part(card, 'target', id))
        expect(
          namesOf(target!).filter((name) => !named.includes(name)),
          `${command}: ${named}`,
        ).toEqual([])
        const facts = target!.state === 'gone' ? [] : target!.facts
        expect(factsOf(card, id), command).toEqual(
          facts.map((fact: ProposalFact) => factText(fact, 'EUR')),
        )
        expect(text(row), command).toContain(String(args['remark']))
      }
      expect([...reads].sort()).toEqual(
        views
          .filter((view) => PREVIEWED_COMMANDS.includes(view.command))
          .map((view) => view.id)
          .sort(),
      )
    })

    // Kills: minor units printed as they are stored, or a yen divided by a hundred.
    it(`AC-8: property: the ${card} card shows any total through formatMoney in the target’s currency`, () => {
      fc.assert(
        fc.property(fc.constantFrom('GBP', 'EUR', 'JPY'), fc.nat(10_000_000), (currency, minor) => {
          const target = { ...order(total(minor)), currency } as ProposalTarget
          const view = request('order.confirm', { target })
          fakeApi([view])
          const { unmount } = renderCards(card, [view])
          try {
            expect(factsOf(card, view.id)).toEqual([norm(`Total: ${formatMoney(minor, currency)}`)])
          } finally {
            unmount()
          }
        }),
        { numRuns: 20 },
      )
    })

    // Kills: a gone record shown as an id alone, or a card that takes the merchant's way to reject it away.
    it(`AC-8: the ${card} card of a request whose record is gone says so with its kind and id and that approving will fail, and both its buttons still work`, async () => {
      const target: ProposalTarget = { state: 'gone', kind: 'product', id: 'prod-gone' }
      const view = request('product.publish', { target })
      fakeApi([view])

      renderCards(card, [view])

      expect(text(part(card, 'target', view.id))).toContain(
        'No longer in the store: product prod-gone',
      )
      expect(text(rowOf(card, view.id))).toContain('Approving this will fail. Reject it.')
      expect(factsOf(card, view.id)).toEqual([])
      expect(
        (['approve', 'reject'] as const).map((verb) => buttonOf(card, verb, view.id).disabled),
      ).toEqual([false, false])
      fireEvent.click(buttonOf(card, 'approve', view.id))
      expect(buttonOf(card, 'approve', view.id).disabled).toBe(true)
      await waitFor(() => expect(buttonOf(card, 'approve', view.id).disabled).toBe(false))
    })

    // Kills: a card that breaks, or shows an empty heading, on a row of a command a later release removed.
    it(`AC-8: the ${card} card of a request that carries no words is headed by its command’s name, beside one that carries them`, () => {
      const bare = request('product.retire', {}, 'p-bare')
      const worded = request('product.publish')
      fakeApi([bare, worded])

      renderCards(card, [bare, worded])

      expect(text(rowOf(card, 'p-bare')).startsWith('product.retire')).toBe(true)
      expect(text(rowOf(card, worded.id)).startsWith('Publish product')).toBe(true)
      expect(screen.queryAllByTestId(`admin-${card}-target-p-bare`)).toEqual([])
    })
  }
})

describe('AC-9: a decided request still says what it was about', () => {
  // Kills: a Decided tab of ids, a change shown as if it were still to come, a read for every decided row.
  it('AC-9: at each decided status both cards show the words, the record and its facts, or that the record is gone, and no change, and read nothing', async () => {
    const decided: ProposalStatus[] = ['approved', 'applied', 'rejected', 'failed']
    const views = decided.flatMap((status) => [
      request('product.update', { status }, `p-found-${status}`),
      request(
        'product.delete',
        { status, target: { state: 'gone', kind: 'product', id: 'prod-9' } },
        `p-gone-${status}`,
      ),
    ])
    const waiting = request('product.update', {}, 'p-waiting')

    for (const card of CARDS) {
      const reads = fakeApi([...views, waiting])
      const { unmount } = renderCards(card, [...views, waiting])
      // The waiting one's change is on screen, so a decided one's would be too.
      await screen.findByTestId(`admin-${card}-change-p-waiting`)

      for (const status of decided) {
        const [found, gone] = [`p-found-${status}`, `p-gone-${status}`]
        expect(text(part(card, 'action', found)), status).toBe('Update product')
        expect(text(part(card, 'target', found)), status).toContain('Ceramic Mug')
        expect(factsOf(card, found), status).toEqual(['Status: active'])
        expect(text(part(card, 'action', gone)), status).toBe('Delete product and its variants')
        expect(text(part(card, 'target', gone)), status).toContain('No longer in the store')
        expect(text(rowOf(card, gone)), status).not.toContain('Approving this will fail')
      }
      expect(
        screen
          .getAllByTestId(new RegExp(`^admin-${card}-change-`))
          .map((el) => el.dataset['testid']),
      ).toEqual([`admin-${card}-change-p-waiting`])
      expect(reads).toEqual(['p-waiting'])
      unmount()
    }
  })
})
