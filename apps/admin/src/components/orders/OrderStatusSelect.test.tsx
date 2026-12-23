import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import fc from 'fast-check'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { RouterProvider, createMemoryRouter } from 'react-router-dom'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { OrderStatus, PaymentState } from '@nymbalhq/types'
import { useShortcuts } from '@/hooks/useShortcuts'
import { JsdomRequest, renderWithProviders } from '@/tests/render'
import {
  STATUS_LABEL,
  fakeOrderApi,
  movedTo,
  orderIn,
  polyfillRadix,
  refusal,
  renderOrderPage,
} from '@/tests/order-page'
import { OrderStatusSelect } from './OrderStatusSelect'

// The status select against a fake admin API that refuses every move with 409.

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

function refusingApi(message: string) {
  const writes: string[] = []
  let answerNow: () => void = () => {}
  const answered = new Promise<void>((resolve) => {
    answerNow = resolve
  })
  vi.stubGlobal('fetch', async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(
      String(input instanceof Request ? input.url : input),
      'http://localhost/admin/',
    )
    const method = (init.method ?? 'GET').toUpperCase()
    if (url.pathname === '/api/csrf') return json({ data: { token: 'csrf-tok' } })
    if (method === 'POST') {
      writes.push(url.pathname)
      await answered
      return json({ error: { code: 'order.invalid_transition', message } }, 409)
    }
    return json({ data: {} })
  })
  return { writes, answerNow }
}

beforeAll(polyfillRadix)

afterEach(() => {
  vi.unstubAllGlobals()
})

// Every move the select offers but Shipped, which opens the ship dialog instead of posting.
const MOVES: Array<{
  from: OrderStatus
  capturedMinor: number
  option: string
  action: string
  /** What the select reads while the move is in flight, when the option names a status. */
  inFlightLabel?: string
}> = [
  { from: 'pending', capturedMinor: 0, option: 'record-payment', action: 'mark-paid' },
  {
    from: 'pending',
    capturedMinor: 0,
    option: 'cancelled',
    action: 'cancel',
    inFlightLabel: 'Cancelled',
  },
  {
    from: 'confirmed',
    capturedMinor: 2500,
    option: 'processing',
    action: 'process',
    inFlightLabel: 'Processing',
  },
  {
    from: 'shipped',
    capturedMinor: 2500,
    option: 'delivered',
    action: 'mark-delivered',
    inFlightLabel: 'Delivered',
  },
]

const messageFor = (move: (typeof MOVES)[number]) =>
  `Order NYM-1 cannot move from ${move.from} by ${move.action}`

describe('a status move the server refuses', () => {
  // Kills: the select only logging the refusal, so the merchant sees the select snap back with no reason.
  it('AC-6: while a move is in flight the select reads the chosen status; each move answered 409 shows the answer’s message in admin-order-status-error, and the select shows the current status again', async () => {
    const outcomes: Array<{
      option: string
      inFlight: string | null
      alert: string | null
      shownAgain: boolean
    }> = []
    for (const move of MOVES) {
      const message = messageFor(move)
      const api = refusingApi(message)
      const answerNow = api.answerNow
      const user = userEvent.setup()
      const view = renderWithProviders(
        <OrderStatusSelect
          orderId="o-1"
          currentStatus={move.from}
          orderNumber="NYM-1"
          capturedMinor={move.capturedMinor}
          paymentState="unpaid"
        />,
      )
      const select = screen.getByTestId('admin-order-status-select')
      const shownBefore = select.textContent

      await user.click(select)
      await user.click(await screen.findByTestId(`admin-order-status-option-${move.option}`))

      await waitFor(() => expect(api.writes).toEqual([`/api/admin/orders/o-1/${move.action}`]))
      const shownInFlight = screen.getByTestId('admin-order-status-select').textContent
      answerNow()
      await waitFor(() =>
        expect(screen.getByTestId('admin-order-status-error'), move.option).toHaveTextContent(
          message,
        ),
      )
      expect(screen.getByTestId('admin-order-status-error')).toHaveAttribute('role', 'alert')
      await waitFor(() =>
        expect(screen.getByTestId('admin-order-status-select').textContent, move.option).toBe(
          shownBefore,
        ),
      )
      outcomes.push({
        option: move.option,
        inFlight: shownInFlight,
        alert: screen.getByTestId('admin-order-status-error').textContent,
        shownAgain: screen.getByTestId('admin-order-status-select').textContent === shownBefore,
      })
      view.unmount()
      vi.unstubAllGlobals()
    }
    expect(outcomes).toEqual(
      MOVES.map((move) => ({
        option: move.option,
        inFlight: expect.stringContaining(move.inFlightLabel ?? ''),
        alert: expect.stringContaining(messageFor(move)),
        shownAgain: true,
      })),
    )
  })

  // Kills: the select rendering a bare status once the refusal's refetch leaves the order no moves, which drops the
  // message along with it.
  it('AC-6: on the order page, Record payment refused 409 because the order was cancelled elsewhere still shows the answer’s message once the refetch shows the order cancelled', async () => {
    const order = orderIn('pending')
    const message = 'Order NYM-1001 cannot move from cancelled by mark-paid'
    const api = fakeOrderApi(order, () => {
      api.setServer('cancelled')
      return refusal(409, 'order.invalid_transition', message)
    })
    const user = userEvent.setup()
    renderOrderPage(order)

    await user.click(
      await screen.findByTestId('admin-order-status-select', undefined, { timeout: 5000 }),
    )
    await user.click(await screen.findByTestId('admin-order-status-option-record-payment'))

    await waitFor(() => expect(api.answered).toBe(1))
    await waitFor(() =>
      expect(screen.getByTestId('admin-order-status-badge')).toHaveTextContent(
        STATUS_LABEL.cancelled,
      ),
    )
    expect(api.writesTo('mark-paid').length, 'mark-paid POSTs').toBe(1)
    expect(screen.getByTestId('admin-order-status-error')).toHaveTextContent(message)
    expect(screen.getByTestId('admin-order-status-error')).toHaveAttribute('role', 'alert')
  })
})

// A partially refunded order moves on only as the status it was refunded at would; refunds stay with the refund dialog.

type User = ReturnType<typeof userEvent.setup>

const OPTION = 'admin-order-status-option-'

/** The moves the select offers (its enabled options), or null when it is the plain label. */
async function offeredMoves(user: User): Promise<string[] | null> {
  const select = screen.queryByTestId('admin-order-status-select')
  if (select === null) return null
  await user.click(select)
  await screen.findByRole('listbox')
  return screen
    .getAllByTestId(new RegExp(`^${OPTION}`))
    .filter((option) => !option.hasAttribute('data-disabled'))
    .map((option) => option.getAttribute('data-testid')!.slice(OPTION.length))
    .sort()
}

function renderSelect(status: OrderStatus, paymentState: PaymentState) {
  return renderWithProviders(
    <OrderStatusSelect
      orderId="o-1"
      currentStatus={status}
      orderNumber="NYM-1001"
      capturedMinor={2500}
      paymentState={paymentState}
    />,
  )
}

const EVERY_STATUS: OrderStatus[] = [
  'pending',
  'confirmed',
  'processing',
  'shipped',
  'delivered',
  'cancelled',
]
const EVERY_PAYMENT: PaymentState[] = ['unpaid', 'paid', 'partially_refunded', 'refunded']
const MONEY_LABELS = ['Refunded', 'Partially Refunded']

describe('the select after a successful move', () => {
  // Kills: the optimistic status outliving the move, so the old label stays while the new order's moves are offered.
  it('AC-5: after a successful move to Processing, when currentStatus then becomes Shipped (a change made elsewhere), the select reads Shipped and offers only Shipped’s moves', async () => {
    const steps: OrderStatus[][] = [['shipped'], ['processing', 'shipped']]
    const seen: Array<[string | null, string[] | null]> = []
    for (const statuses of steps) {
      const order = orderIn('confirmed')
      const api = fakeOrderApi(order, () => movedTo(order, 'processing'))
      const user = userEvent.setup()
      const select = (status: OrderStatus) => (
        <OrderStatusSelect
          orderId="o-1"
          currentStatus={status}
          orderNumber="NYM-1001"
          capturedMinor={2500}
          paymentState="paid"
        />
      )
      const view = renderWithProviders(select('confirmed'))

      await user.click(screen.getByTestId('admin-order-status-select'))
      await user.click(await screen.findByTestId(`${OPTION}processing`))
      await waitFor(() => expect(api.answered).toBe(1))
      for (const status of statuses) view.rerender(select(status))

      await waitFor(() =>
        expect(screen.getByTestId('admin-order-status-select')).toHaveTextContent(
          STATUS_LABEL.shipped,
        ),
      )
      const shown = screen.getByTestId('admin-order-status-select').textContent
      const offered = await offeredMoves(user)
      seen.push([shown, offered])
      await user.keyboard('{Escape}')
      view.unmount()
      vi.unstubAllGlobals()
    }
    expect(seen).toEqual(steps.map(() => [`${STATUS_LABEL.shipped} (current)`, ['delivered']]))
  })
})

describe('the status select follows the fulfilment moves', () => {
  // Kills: the select still narrowing by history, a fully refunded order offered processing or shipped, a paid order
  // offered cancel, or a pick posting the wrong action or twice.
  it('AC-15: a confirmed order offers Processing whether or not partly refunded; a fully refunded confirmed or processing order is the plain label; a fully refunded shipped order offers Delivered; no status ever offers or holds Refunded or Partially Refunded; picking Processing posts one …/process and Delivered one …/mark-delivered', async () => {
    const cells: Array<[OrderStatus, PaymentState, string[] | null, string | null]> = [
      ['confirmed', 'paid', ['processing'], null],
      ['confirmed', 'partially_refunded', ['processing'], null],
      ['processing', 'partially_refunded', ['shipped'], null],
      ['confirmed', 'refunded', null, STATUS_LABEL.confirmed],
      ['processing', 'refunded', null, STATUS_LABEL.processing],
      ['shipped', 'refunded', ['delivered'], null],
      ['delivered', 'refunded', null, STATUS_LABEL.delivered],
    ]
    const seen: unknown[] = []
    for (const [status, payment] of cells) {
      fakeOrderApi(orderIn(status), () => refusal(500, 'test.unexpected', 'no write expected'))
      const user = userEvent.setup()
      const view = renderSelect(status, payment)
      const offered = await offeredMoves(user)
      seen.push([status, payment, offered, offered === null ? view.container.textContent : null])
      await user.keyboard('{Escape}')
      view.unmount()
      vi.unstubAllGlobals()
    }
    expect(seen).toEqual(cells)

    const heldMoney: unknown[] = []
    for (const status of EVERY_STATUS) {
      for (const payment of EVERY_PAYMENT) {
        fakeOrderApi(orderIn(status), () => refusal(500, 'test.unexpected', 'no write expected'))
        const user = userEvent.setup()
        const view = renderSelect(status, payment)
        const offered = await offeredMoves(user)
        heldMoney.push(
          ...(offered ?? []).filter((o) => o === 'refunded' || o === 'partially_refunded'),
          ...MONEY_LABELS.filter((label) => view.container.textContent === label),
        )
        await user.keyboard('{Escape}')
        view.unmount()
        vi.unstubAllGlobals()
      }
    }
    expect(heldMoney).toEqual([])

    const picks: Array<[OrderStatus, PaymentState, OrderStatus, string]> = [
      ['confirmed', 'partially_refunded', 'processing', 'process'],
      ['shipped', 'refunded', 'delivered', 'mark-delivered'],
    ]
    const posted: unknown[] = []
    for (const [status, payment, pick] of picks) {
      const order = orderIn(status)
      const api = fakeOrderApi(order, () => movedTo(order, pick))
      const user = userEvent.setup()
      const view = renderSelect(status, payment)
      await user.click(await screen.findByTestId('admin-order-status-select'))
      await user.click(await screen.findByTestId(`${OPTION}${pick}`))
      await waitFor(() => expect(api.answered).toBe(1))
      posted.push([status, payment, pick, api.writes.map((w) => w.action)])
      view.unmount()
      vi.unstubAllGlobals()
    }
    expect(posted).toEqual(picks.map(([s, p, pick, action]) => [s, p, pick, [action]]))
  })

  // Kills: the order page not handing the payment state to the select, so a fully refunded order offers shipping.
  it('AC-15: on the order page a confirmed order refunded in full keeps the badge Confirmed, reads Refunded in the payment panel and offers no move', async () => {
    const order = orderIn('confirmed', { refundedMinor: 2500 })
    const api = fakeOrderApi(order, () => refusal(500, 'test.unexpected', 'no write expected'))
    const user = userEvent.setup()
    const view = renderOrderPage(order)
    const badge = await screen.findByTestId('admin-order-status-badge', undefined, {
      timeout: 5000,
    })
    expect(badge).toHaveTextContent(STATUS_LABEL.confirmed)
    expect(screen.getByTestId('admin-order-payment-state')).toHaveTextContent('Refunded')
    expect(screen.queryByTestId('admin-order-status-select')).toBeNull()
    expect(await offeredMoves(user)).toBeNull()
    expect(view.container.textContent).toContain(STATUS_LABEL.confirmed)
    expect(api.writes).toEqual([])
  })
})

// A key typed while the select has focus and its list is closed. Each order below has a move a lone letter would pick
// by typeahead: r and c on the unpaid pending order, p on the confirmed one, s on the processing one, d on the shipped.

const KEYED: Array<{ status: OrderStatus; capturedMinor: number; paymentState: PaymentState }> = [
  { status: 'pending', capturedMinor: 0, paymentState: 'unpaid' },
  { status: 'confirmed', capturedMinor: 2500, paymentState: 'paid' },
  { status: 'processing', capturedMinor: 2500, paymentState: 'paid' },
  { status: 'shipped', capturedMinor: 2500, paymentState: 'paid' },
]

const LETTERS_AND_DIGITS = [
  ...'abcdefghijklmnopqrstuvwxyz',
  ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
  ...'0123456789',
]

/** Lets a write the key may have started reach the fake API: the CSRF read, then the POST. */
async function settle() {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await new Promise<void>((resolve) => setImmediate(resolve))
    })
  }
}

function renderKeyed(order: (typeof KEYED)[number]) {
  return renderWithProviders(
    <OrderStatusSelect
      orderId="o-1"
      currentStatus={order.status}
      orderNumber="NYM-1001"
      capturedMinor={order.capturedMinor}
      paymentState={order.paymentState}
    />,
  )
}

/** The labels of the open list's options, in order. */
const listedLabels = () =>
  screen.queryAllByRole('option').map((option) => option.textContent?.trim() ?? '')

describe('a key typed on the closed status select', () => {
  // Kills: Radix typeahead reaching the change handler, so `d` on a shipped order posts mark-delivered.
  it('AC-1: property: on an unpaid pending, a confirmed, a processing and a shipped order, any letter in either case or digit typed on the focused, closed select sends no write, opens no ship dialog and leaves the select reading the current status', async () => {
    const byStatus = new Map(KEYED.map((order) => [order.status, order]))
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...KEYED),
        fc.constantFrom(...LETTERS_AND_DIGITS),
        async (order, key) => {
          const api = fakeOrderApi(orderIn(order.status), () =>
            refusal(500, 'test.unexpected', 'no write expected'),
          )
          const user = userEvent.setup()
          const view = renderKeyed(order)
          try {
            const select = screen.getByTestId('admin-order-status-select')
            const before = select.textContent
            act(() => select.focus())
            await user.keyboard(key)
            await settle()
            expect(
              {
                writes: api.writes.map((w) => w.action),
                dialog: screen.queryByRole('dialog'),
                shown: screen.queryByTestId('admin-order-status-select')?.textContent,
              },
              `"${key}" on a ${order.status} order`,
            ).toEqual({ writes: [], dialog: null, shown: before })
          } finally {
            view.unmount()
            vi.unstubAllGlobals()
          }
        },
      ),
      {
        numRuns: 40,
        endOnFailure: true,
        examples: [
          [byStatus.get('shipped')!, 'd'],
          [byStatus.get('shipped')!, 'D'],
          [byStatus.get('confirmed')!, 'p'],
          [byStatus.get('pending')!, 'c'],
          [byStatus.get('pending')!, 'r'],
          [byStatus.get('processing')!, 's'],
        ],
      },
    )
  }, 60_000)
})

describe('the status select still opens and picks from the keyboard', () => {
  const PENDING = KEYED[0]!
  const PENDING_LABELS = [
    `${STATUS_LABEL.pending} (current)`,
    'Record payment',
    STATUS_LABEL.cancelled,
  ]

  // Kills: a handler that also blocks Space or the open keys; on base, Space within a second of a letter does not open.
  it('AC-2: Enter, Space, ArrowDown and ArrowUp each open the closed list, also straight after a letter, and opening sends no write', async () => {
    const cases: Array<{ before: string; key: string }> = []
    for (const before of ['', 'x', 'c']) {
      for (const key of ['{Enter}', '[Space]', '{ArrowDown}', '{ArrowUp}'])
        cases.push({ before, key })
    }
    const seen: unknown[] = []
    for (const { before, key } of cases) {
      const api = fakeOrderApi(orderIn('pending'), () =>
        refusal(500, 'test.unexpected', 'no write expected'),
      )
      const user = userEvent.setup()
      const view = renderKeyed(PENDING)
      const select = screen.getByTestId('admin-order-status-select')
      act(() => select.focus())
      if (before !== '') await user.keyboard(before)
      await user.keyboard(key)
      await settle()
      seen.push({ before, key, listed: listedLabels(), writes: api.writes.map((w) => w.action) })
      view.unmount()
      vi.unstubAllGlobals()
    }
    expect(seen).toEqual(
      cases.map(({ before, key }) => ({ before, key, listed: PENDING_LABELS, writes: [] })),
    )
  })

  // Kills: a handler that also swallows letters inside the open list, or a letter there that posts by itself.
  it('AC-2: in the open list a letter moves to its option without a write, and Enter then sends that one move, once', async () => {
    const order = orderIn('pending')
    const api = fakeOrderApi(order, () => movedTo(order, 'cancelled'))
    const user = userEvent.setup()
    renderKeyed(PENDING)
    act(() => screen.getByTestId('admin-order-status-select').focus())
    await user.keyboard('{Enter}')
    await screen.findByRole('listbox')

    await user.keyboard('c')
    await settle()
    expect(
      {
        focused: document.activeElement?.getAttribute('data-testid'),
        writes: api.writes.map((w) => w.action),
      },
      'after c in the open list',
    ).toEqual({ focused: 'admin-order-status-option-cancelled', writes: [] })

    await user.keyboard('{Enter}')
    await waitFor(() => expect(api.answered).toBe(1))
    await settle()
    expect(api.writes.map((w) => w.action)).toEqual(['cancel'])
    expect(api.writes.length, 'writes after Enter').toBe(api.answered)
  })
})

describe('the page shortcuts from the focused status select', () => {
  function Shortcuts() {
    useShortcuts()
    return null
  }

  /** The shipped order's select on its order route, beside the shortcut listener; `/` is the dashboard. */
  function renderOnOrderRoute() {
    vi.stubGlobal('Request', JsdomRequest)
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    const router = createMemoryRouter(
      [
        { path: '/', element: <p>Dashboard</p> },
        {
          path: '/orders/:orderNumber',
          element: (
            <>
              <Shortcuts />
              <OrderStatusSelect
                orderId="o-1"
                currentStatus="shipped"
                orderNumber="NYM-1001"
                capturedMinor={2500}
                paymentState="paid"
              />
            </>
          ),
        },
      ],
      { initialEntries: ['/orders/NYM-1001'] },
    )
    const view = render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    )
    return { ...view, path: () => router.state.location.pathname }
  }

  afterEach(() => {
    vi.useRealTimers()
  })

  // Kills: on base the paused pair also moves the order (Radix has forgotten the g and finds Delivered by d); a fix that
  // stops the key's propagation loses the shortcut.
  it('AC-3: g then d from the focused, closed select goes to the dashboard with no write, both at once and after 1.2 s', async () => {
    const seen: unknown[] = []
    for (const pauseMs of [0, 1200]) {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      // Testing Library drains each event with a setTimeout(0) and advances it only for a `jest` it can see.
      vi.stubGlobal('jest', { advanceTimersByTime: (ms: number) => vi.advanceTimersByTime(ms) })
      const order = orderIn('shipped')
      const api = fakeOrderApi(order, () => movedTo(order, 'delivered'))
      const user = userEvent.setup({ delay: null })
      const view = renderOnOrderRoute()
      const start = view.path()
      act(() => screen.getByTestId('admin-order-status-select').focus())

      await user.keyboard('g')
      await act(async () => {
        await vi.advanceTimersByTimeAsync(pauseMs)
      })
      await user.keyboard('d')
      await settle()
      seen.push({ pauseMs, from: start, to: view.path(), writes: api.writes.map((w) => w.action) })
      view.unmount()
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
    expect(seen).toEqual([
      { pauseMs: 0, from: '/orders/NYM-1001', to: '/', writes: [] },
      { pauseMs: 1200, from: '/orders/NYM-1001', to: '/', writes: [] },
    ])
  })

  // Kills: a fix that blocks every one-character key, modifiers included, which takes reload and copy from the browser.
  it('AC-3: Ctrl or Meta with a letter on the focused, closed select keeps its browser default and moves nothing', async () => {
    const order = orderIn('shipped')
    const api = fakeOrderApi(order, () => movedTo(order, 'delivered'))
    const view = renderOnOrderRoute()
    const select = screen.getByTestId('admin-order-status-select')
    const before = select.textContent
    act(() => select.focus())
    const chords = [
      { key: 'r', ctrlKey: true },
      { key: 'c', ctrlKey: true },
      { key: 'd', ctrlKey: true },
      { key: 'r', metaKey: true },
      { key: 'c', metaKey: true },
      { key: 'v', metaKey: true },
    ]
    // fireEvent answers false when a handler prevented the default.
    const kept = chords.map((chord) => fireEvent.keyDown(select, chord))
    await settle()
    expect(kept).toEqual(chords.map(() => true))
    expect(screen.getByTestId('admin-order-status-select').textContent).toBe(before)
    expect({ path: view.path(), writes: api.writes }).toEqual({
      path: '/orders/NYM-1001',
      writes: [],
    })
  })
})
