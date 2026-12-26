import { afterEach, describe, expect, it, vi } from 'vitest'
import { screen, waitFor } from '@testing-library/react'
import fc from 'fast-check'
import type { ProposalTarget, ProposalView } from '@nymbalhq/types'
import { renderWithProviders } from '@/tests/render'
import { formatMoney } from '@/lib/money'
import { AssistantProposalCard } from '@/components/assistant/AssistantProposalCard'
import { ProposalCard } from './ProposalCard'

// The inbox card and the assistant panel's card of a pending proposal show what the write acts on, from the proposal
// itself, and read `GET /api/admin/proposals/:id` for what it changes, `<label>: <current> → <proposed>`: money through
// formatMoney in the preview's currency, counts for a collection. The arguments stay listed. A command the server
// previews nothing for sends no such read. The API is faked at fetch; the cards and their hooks are the real ones.

interface Change {
  label: string
  kind: 'value' | 'money' | 'collection'
  current: string | number | null
  proposed: string | number | null
  changed?: boolean
}
interface Preview {
  changes: Change[]
  currency: string
}

const AT = '2026-11-05T10:00:00.000Z'

function proposal(
  id: string,
  command: string,
  tool: string,
  args: Record<string, unknown>,
  target?: ProposalTarget,
): ProposalView {
  return {
    id,
    tool,
    title: tool.replaceAll('_', '.'),
    command,
    args,
    handles: [],
    idempotencyKey: null,
    status: 'pending',
    proposer: { userId: 'admin-1', agent: { name: 'nymbal-assistant' } },
    correlationId: `${id}-turn.1`,
    createdAt: AT,
    ...(target !== undefined && { target }),
  }
}

/** A record the store holds, as a view names it. */
const found = (
  kind: 'product' | 'variant' | 'order' | 'category',
  id: string,
  label: string,
): ProposalTarget => ({ state: 'found', kind, id, label, facts: [] })

/** `GET /api/admin/proposals/:id` answering each proposal with its preview (none for the ids without one). */
function fakeApi(views: Array<{ view: ProposalView; preview?: Preview }>) {
  const reads = new Map<string, number>()
  vi.stubGlobal('fetch', async (input: string | URL | Request) => {
    const url = new URL(String(input instanceof Request ? input.url : input), 'http://localhost/')
    const id = /^\/api\/admin\/proposals\/([^/]+)$/.exec(url.pathname)?.[1]
    const read = views.find((v) => v.view.id === id)
    if (read !== undefined) {
      reads.set(read.view.id, (reads.get(read.view.id) ?? 0) + 1)
      const data = read.preview === undefined ? read.view : { ...read.view, preview: read.preview }
      return new Response(JSON.stringify({ data }), { status: 200 })
    }
    return new Response(JSON.stringify({ error: { code: 'not_mocked', message: url.pathname } }), {
      status: 404,
    })
  })
  return (id: string) => reads.get(id) ?? 0
}

afterEach(() => {
  vi.unstubAllGlobals()
})

type Card = 'inbox' | 'assistant'

function renderCards(card: Card, views: ProposalView[]) {
  return renderWithProviders(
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
}

const text = (el: Element) => (el.textContent ?? '').replace(/\s+/g, ' ').trim()
const norm = (s: string) => s.replace(/\s+/g, ' ').trim()

/** The change lines a card shows for `id`, once there are `count` of them. */
async function changeLines(card: Card, id: string, count: number): Promise<string[]> {
  await waitFor(() =>
    expect(screen.queryAllByTestId(`admin-${card}-change-${id}`).length).toBe(count),
  )
  return screen.getAllByTestId(`admin-${card}-change-${id}`).map(text)
}

const moneyShown = (minor: number | null, currency: string) =>
  minor === null ? 'none' : formatMoney(minor, currency)

const LONG = 'A '.repeat(100).trim() + ' long description'

const CASES: Array<{
  command: string
  tool: string
  args: Record<string, unknown>
  target: ProposalTarget
  preview: Preview
  lines: string[]
}> = [
  {
    command: 'product.update',
    tool: 'admin_products_update',
    args: {
      id: 'prod-1',
      name: 'Stoneware Mug',
      description: LONG,
      media: [{ url: 'a', altText: '', position: 0 }],
      variants: [{ id: 'var-1', priceMinor: 2100, compareAtPriceMinor: 3000 }],
    },
    target: found('product', 'prod-1', 'Ceramic Mug'),
    preview: {
      changes: [
        { label: 'Name', kind: 'value', current: 'Ceramic Mug', proposed: 'Stoneware Mug' },
        { label: 'Description', kind: 'value', current: 'Short.', proposed: LONG },
        { label: 'Media', kind: 'collection', current: 3, proposed: 2, changed: true },
        { label: 'Categories', kind: 'collection', current: 1, proposed: 1, changed: false },
        { label: 'Price of Default', kind: 'money', current: 1500, proposed: 2100 },
        { label: 'Compare-at price of Default', kind: 'money', current: null, proposed: 3000 },
      ],
      currency: 'GBP',
    },
    lines: [
      'Name: Ceramic Mug → Stoneware Mug',
      `Description: Short. → ${LONG.slice(0, 120)}…`,
      'Media: 3 → 2 items, changed',
      'Categories: 1 → 1 items',
      'Price of Default: £15.00 → £21.00',
      'Compare-at price of Default: none → £30.00',
    ],
  },
  {
    command: 'inventory.adjust',
    tool: 'admin_inventory_adjust',
    args: { variantId: 'var-9', delta: 40, reason: 'manual' },
    target: found('variant', 'var-9', 'Runner Socks, Default (SOCK-1)'),
    preview: {
      changes: [{ label: 'Stock', kind: 'value', current: 12, proposed: 52 }],
      currency: 'GBP',
    },
    lines: ['Stock: 12 → 52'],
  },
  {
    command: 'order.refund',
    tool: 'admin_orders_refund',
    args: { id: 'ord-1', amountMinor: 2500 },
    target: found('order', 'ord-1', '#1042'),
    preview: {
      changes: [{ label: 'Refunded', kind: 'money', current: 0, proposed: 2500 }],
      currency: 'GBP',
    },
    lines: ['Refunded: £0.00 → £25.00'],
  },
  {
    command: 'order.cancel',
    tool: 'admin_orders_cancel',
    args: { id: 'ord-2' },
    target: found('order', 'ord-2', '#1043'),
    preview: {
      changes: [{ label: 'Status', kind: 'value', current: 'pending', proposed: 'cancelled' }],
      currency: 'GBP',
    },
    lines: ['Status: pending → cancelled'],
  },
]

describe('AC-12: a pending proposal’s card shows what it acts on and what it changes', () => {
  for (const card of ['inbox', 'assistant'] as const) {
    it.each(CASES)(
      `AC-12: the ${card} card of a pending $command reads its proposal once and shows the target’s label and each change as "<label>: <current> → <proposed>", the arguments still listed`,
      async ({ command, tool, args, target, preview, lines }) => {
        const id = `p-${command}`
        const view = proposal(id, command, tool, args, target)
        const readsOf = fakeApi([{ view, preview }])

        renderCards(card, [view])

        expect(await changeLines(card, id, lines.length)).toEqual(lines.map(norm))
        expect(text(screen.getByTestId(`admin-${card}-target-${id}`))).toContain(
          target.state === 'found' ? target.label : '',
        )
        expect(readsOf(id)).toBe(1)
        // The arguments stay listed below: every key, and every text value whole.
        const shown = text(
          screen.getByTestId(
            card === 'inbox' ? `admin-inbox-row-${id}` : `admin-assistant-proposal-${id}`,
          ),
        )
        const listed = Object.entries(args).flatMap(([key, value]) =>
          typeof value === 'string' ? [key, norm(value)] : [key],
        )
        expect(listed.filter((part) => !shown.includes(part))).toEqual([])
      },
    )

    it(`AC-12: property: the ${card} card shows any price and refund through formatMoney in the preview’s currency, dividing minor units`, async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.constantFrom('GBP', 'EUR', 'USD'),
          fc.nat(10_000_000),
          fc.nat(10_000_000),
          fc.nat(10_000_000),
          async (currency, current, proposed, refunded) => {
            const id = `p-money-${currency}-${current}-${proposed}-${refunded}`
            const view = proposal(
              id,
              'product.update',
              'admin_products_update',
              { id: 'prod-1', variants: [{ id: 'var-1', priceMinor: proposed }] },
              found('product', 'prod-1', 'Mug'),
            )
            const refundId = `${id}-refund`
            const refund = proposal(
              refundId,
              'order.refund',
              'admin_orders_refund',
              { id: 'ord-1', amountMinor: refunded },
              found('order', 'ord-1', '#7'),
            )
            fakeApi([
              {
                view,
                preview: {
                  changes: [{ label: 'Price of Large', kind: 'money', current, proposed }],
                  currency,
                },
              },
              {
                view: refund,
                preview: {
                  changes: [
                    { label: 'Refunded', kind: 'money', current, proposed: current + refunded },
                  ],
                  currency,
                },
              },
            ])
            const rendered = renderCards(card, [view, refund])
            try {
              expect(await changeLines(card, id, 1)).toEqual([
                norm(
                  `Price of Large: ${moneyShown(current, currency)} → ${moneyShown(proposed, currency)}`,
                ),
              ])
              expect(await changeLines(card, refundId, 1)).toEqual([
                norm(
                  `Refunded: ${moneyShown(current, currency)} → ${moneyShown(current + refunded, currency)}`,
                ),
              ])
            } finally {
              rendered.unmount()
              vi.unstubAllGlobals()
            }
          },
        ),
        // A failing run waits out its lookups; one is enough to read, so it is not shrunk.
        { numRuns: 12, endOnFailure: true },
      )
    }, 30_000)

    it(`AC-12: the ${card} card of a proposal whose target is gone says so with its id and shows no change; a pending product.create beside it sends no read of its own and shows the new product’s name and no change`, async () => {
      const gone = proposal(
        'p-gone',
        'order.cancel',
        'admin_orders_cancel',
        { id: 'ord-missing' },
        { state: 'gone', kind: 'order', id: 'ord-missing' },
      )
      const create = proposal(
        'p-create',
        'product.create',
        'admin_products_create',
        { slug: 'linen-apron', name: 'Linen Apron' },
        { state: 'new', kind: 'product', label: 'Linen Apron', facts: [] },
      )
      const readsOf = fakeApi([
        { view: gone, preview: { changes: [], currency: 'GBP' } },
        { view: create },
      ])

      renderCards(card, [gone, create])

      await waitFor(() => expect(readsOf('p-gone')).toBe(1))
      expect(text(screen.getByTestId(`admin-${card}-target-p-gone`))).toContain(
        'No longer in the store: order ord-missing',
      )
      expect(text(screen.getByTestId(`admin-${card}-target-p-create`))).toContain('Linen Apron')
      expect(readsOf('p-create')).toBe(0)
      expect(screen.queryAllByTestId(/^admin-(inbox|assistant)-change-/)).toEqual([])
    })
  }
})

describe('AC-18: the card of copy an import proposed', () => {
  it('AC-18: property: a role:import card shows the text now and the text proposed whole, whatever their length; the same change from any other proposer is cut at 120 characters', async () => {
    const words = fc
      .array(fc.constantFrom('plain', 'lamp', 'shade', 'desk', 'a', 'handsome'), {
        minLength: 1,
        maxLength: 120,
      })
      .map((w) => w.join(' '))
    const cut = (s: string) => (s.length > 120 ? `${s.slice(0, 120)}…` : s)
    await fc.assert(
      fc.asyncProperty(
        words,
        words,
        fc.constantFrom('admin-1', 'role:content', null),
        async (current, proposed, other) => {
          const from = (id: string, userId: string | null) => ({
            ...proposal(
              id,
              'product.update',
              'admin_products_update',
              { id: 'prod-1', description: proposed },
              found('product', 'prod-1', 'Desk Lamp'),
            ),
            proposer: { userId, agent: { name: 'nymbal-import' } },
          })
          const views = [from('p-import', 'role:import'), from('p-other', other)]
          const preview: Preview = {
            changes: [{ label: 'Description', kind: 'value', current, proposed }],
            currency: 'GBP',
          }
          fakeApi(views.map((view) => ({ view, preview })))
          const rendered = renderCards('inbox', views)
          try {
            expect(await changeLines('inbox', 'p-import', 1)).toEqual([
              norm(`Description: ${current} → ${proposed}`),
            ])
            expect(await changeLines('inbox', 'p-other', 1)).toEqual([
              norm(`Description: ${cut(current)} → ${cut(proposed)}`),
            ])
          } finally {
            rendered.unmount()
            vi.unstubAllGlobals()
          }
        },
      ),
      { numRuns: 25, endOnFailure: true, examples: [[LONG, `${LONG}, twice`, 'role:content']] },
    )
  }, 30_000)
})

describe('AC-16: a pending category update’s card', () => {
  // Kills: a card that reads a preview only for the older commands and shows an id, or that cuts the guide everywhere.
  it('AC-16: the inbox card names the category, shows the first 120 characters of the current guide and of the proposed one, and holds the proposed guide whole in the arguments', async () => {
    const guideOf = (word: string) =>
      Array.from({ length: 3 }, (_, i) =>
        `${word} paragraph ${i + 1}. ${`${word} advice on choosing a bag. `.repeat(6)}`.trim(),
      ).join('\n\n')
    const [current, proposed] = [guideOf('Older'), guideOf('Newer')]
    expect(Math.min(current.length, proposed.length)).toBeGreaterThan(400)
    const view = proposal(
      'p-guide',
      'category.update',
      'admin_categories_update',
      { id: 'cat-1', guide: proposed },
      found('category', 'cat-1', 'Harbour Bags'),
    )
    const readsOf = fakeApi([
      {
        view,
        preview: {
          changes: [{ label: 'Buying guide', kind: 'value', current, proposed }],
          currency: 'GBP',
        },
      },
    ])

    renderCards('inbox', [view])

    expect(await changeLines('inbox', view.id, 1)).toEqual([
      norm(`Buying guide: ${current.slice(0, 120)}… → ${proposed.slice(0, 120)}…`),
    ])
    expect(text(screen.getByTestId(`admin-inbox-target-${view.id}`))).toBe('Harbour Bags')
    expect(readsOf(view.id)).toBe(1)
    const row = text(screen.getByTestId(`admin-inbox-row-${view.id}`))
    expect(row).toContain(norm(proposed))
    expect(row).not.toContain(norm(current))
  })
})
