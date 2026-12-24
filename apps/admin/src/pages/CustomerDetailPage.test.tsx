import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Link, Route, Routes } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { addWhile, answered, noteStore, WHILE_ADDING, write } from '@/tests/note-box'
import { orderIn } from '@/tests/order-page'
import { renderWithProviders } from '@/tests/render'
import { CustomerDetailPage } from './CustomerDetailPage'

// The customer page against a fake admin API that answers each route in its real envelope: a customer's notes ride in
// their metadata, and a POST adds one.

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

const CUSTOMER = {
  id: 'c-1',
  email: 'grace.orders@customers.test',
  firstName: 'Grace',
  lastName: 'Buyer',
  phone: '',
  addresses: [],
  orderCount: 3,
  totalSpentMinor: 6500,
  metadata: {},
  roles: ['customer'],
  requiresPasswordReset: false,
  createdAt: '2026-10-01T10:00:00.000Z',
  updatedAt: '2026-10-01T10:00:00.000Z',
}

const ORDERS = [
  orderIn('delivered', { id: 'o-31', orderNumber: 'NYM-1031' }),
  orderIn('confirmed', { id: 'o-32', orderNumber: 'NYM-1032', refundedMinor: 1000 }),
  orderIn('pending', { id: 'o-33', orderNumber: 'NYM-1033' }),
].map((o) => ({ ...o, customerId: CUSTOMER.id }))

const AT_START = '2026-10-01T10:00:00.000Z'

const HARRY = {
  ...CUSTOMER,
  id: 'c-2',
  email: 'harry.orders@customers.test',
  firstName: 'Harry',
}

function fakeApi(notes = noteStore()) {
  vi.stubGlobal('fetch', async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(
      String(input instanceof Request ? input.url : input),
      'http://localhost/admin/',
    )
    if (url.pathname === '/api/csrf') return json({ data: { token: 'csrf-tok' } })
    const noted = /^\/api\/admin\/customers\/([^/]+)\/notes$/.exec(url.pathname)?.[1]
    if (noted !== undefined && init.method === 'POST') {
      const sent = JSON.parse(String(init.body)) as { body?: string }
      const a = await notes.post(noted, sent, 'customers.invalid')
      return json(a.body, a.status)
    }
    const customer = [CUSTOMER, HARRY].find((c) => url.pathname === `/api/admin/customers/${c.id}`)
    if (customer !== undefined) {
      return json({
        data: {
          customer: { ...customer, metadata: { adminNotes: notes.of(customer.id) } },
          stats: {
            orderCount: 3,
            lifetimeRevenueMinor: 3500,
            avgOrderValueMinor: 1750,
            firstOrderAt: ORDERS[0]!.createdAt,
            lastOrderAt: ORDERS[2]!.createdAt,
          },
        },
      })
    }
    // GET /api/admin/customers/:id/orders answers `ok(orders)`: the array is the envelope's data.
    if (url.pathname === `/api/admin/customers/${CUSTOMER.id}/orders`) return json({ data: ORDERS })
    if (url.pathname === `/api/admin/customers/${HARRY.id}/orders`) return json({ data: [] })
    if (/^\/api\/admin\/customers\/[^/]+\/history$/.test(url.pathname)) {
      return json({
        data: { historyStartsAt: AT_START, retentionDays: 90, entries: [], nextCursor: null },
      })
    }
    return json({ data: {} })
  })
}

afterEach(() => {
  vi.unstubAllGlobals()
})

/** The page at `id`, beside a link to each customer: a move that keeps the page mounted, with no reload. */
function renderPage(id: string) {
  return renderWithProviders(
    <>
      <Link to={`/customers/${CUSTOMER.id}`}>Go to Grace</Link>
      <Link to={`/customers/${HARRY.id}`}>Go to Harry</Link>
      <Routes>
        <Route path="/customers/:id" element={<CustomerDetailPage />} />
      </Routes>
    </>,
    { initialPath: `/customers/${id}` },
  )
}

describe('the customer’s Order History', () => {
  // Kills: the hook reading `.orders` of the route's array, which is undefined, so the tab says "No orders".
  it('AC-2: with the orders route answering { data: [order, …] }, Order History shows one row per order, each with its order number', async () => {
    fakeApi()
    renderPage(CUSTOMER.id)

    for (const order of ORDERS) {
      const row = await screen.findByTestId(`admin-customer-orders-row-${order.id}`, undefined, {
        timeout: 3000,
      })
      expect(row).toHaveTextContent(order.orderNumber)
    }
    const rows = [...document.querySelectorAll('[data-testid^="admin-customer-orders-row-"]')]
    expect(rows.map((r) => r.getAttribute('data-testid')).sort(), 'Order History rows').toEqual(
      ORDERS.map((o) => `admin-customer-orders-row-${o.id}`).sort(),
    )
  })
})

const NOTES = 'admin-customer-notes'
const notesCard = () => within(screen.getByTestId(NOTES))
const box = () => notesCard().getByRole<HTMLTextAreaElement>('textbox')
const addButton = () => notesCard().getByRole('button')

describe('text typed while a customer’s note is being added', () => {
  // Kills: the answer emptying the box of words typed after the note was sent; or the sent note, typed with spaces
  // around it, left in the box and added twice.
  it('AC-8: once the note is answered, an untouched box is empty, text added after the note stays alone and a rewritten box stays whole; the next Add posts only that', async () => {
    const seen: unknown[] = []
    for (const during of WHILE_ADDING) {
      const store = noteStore()
      fakeApi(store)
      const view = renderPage(CUSTOMER.id)
      await screen.findByTestId(NOTES, undefined, { timeout: 5000 })
      seen.push({
        what: during.what,
        ...(await addWhile(store, CUSTOMER.id, { box, add: addButton }, during)),
      })
      view.unmount()
      vi.unstubAllGlobals()
    }

    expect(seen).toEqual(
      WHILE_ADDING.map(({ what, typed, left }) => ({
        what,
        left,
        posted: [typed.trim(), ...(left === '' ? [] : [left])],
      })),
    )
  }, 20_000)
})

describe('a customer’s unsent note across the page’s tabs', () => {
  // Kills: the box's text held inside the Overview tab, which unmounts while History is open, so a half-typed note
  // is gone on the way back.
  it('a note typed and not sent is still in the box after a visit to History, and Add then posts it once', async () => {
    const store = noteStore()
    fakeApi(store)
    const user = userEvent.setup()
    renderPage(CUSTOMER.id)
    await screen.findByTestId(NOTES, undefined, { timeout: 5000 })
    write(box(), 'Half a note')

    await user.click(screen.getByTestId('admin-customer-tab-history'))
    await user.click(screen.getByTestId('admin-customer-tab-overview'))

    expect(box().value, 'the box after History and back').toBe('Half a note')
    fireEvent.click(addButton())
    await waitFor(() => expect(store.of(CUSTOMER.id).map((n) => n.body)).toEqual(['Half a note']))
    expect(store.sent).toEqual([{ id: CUSTOMER.id, body: 'Half a note' }])
    await waitFor(() => expect(box().value).toBe(''))
  })
})

describe('a customer’s note box belongs to that customer', () => {
  const AT = '2026-11-01T10:00:00.000Z'
  const seeded = () =>
    noteStore({
      [CUSTOMER.id]: [{ body: 'On Grace', actor: 'system', at: AT }],
      [HARRY.id]: [{ body: 'On Harry', actor: 'system', at: AT }],
    })
  const added = (store: ReturnType<typeof noteStore>, id: string) =>
    store
      .of(id)
      .slice(1)
      .map((n) => n.body)
  const goTo = async (name: 'Grace' | 'Harry') => {
    fireEvent.click(screen.getByRole('link', { name: `Go to ${name}` }))
    await waitFor(() => expect(notesCard().getByText(`On ${name}`)).toBeInTheDocument(), {
      timeout: 5000,
    })
  }
  /** Opens Harry, so that he is cached, then moves to Grace. */
  async function atGrace(store: ReturnType<typeof noteStore>) {
    fakeApi(store)
    renderPage(HARRY.id)
    await screen.findByText('On Harry', undefined, { timeout: 5000 })
    await goTo('Grace')
  }

  // Kills: one box for every customer, so a note typed for one is saved on another.
  it('AC-11: a note typed for one customer and not sent is not in the box of another, already cached, after a move there; Add posts only what was typed for the second', async () => {
    const store = seeded()
    await atGrace(store)
    write(box(), 'Called')
    await goTo('Harry')

    expect(box().value, 'Harry’s box').toBe('')
    write(box(), 'Prefers email')
    fireEvent.click(addButton())
    await waitFor(() => expect(added(store, HARRY.id)).toEqual(['Prefers email']))
    expect(store.sent).toEqual([{ id: HARRY.id, body: 'Prefers email' }])
  })

  // Kills: a box only emptied on the move: the first customer's note in flight then holds the second's Add, and its
  // answer cuts the second's text.
  it('AC-11: with one customer’s note still being added, another’s Add sends at once, and the first’s answer leaves the second’s box as typed', async () => {
    const store = seeded()
    store.hold(CUSTOMER.id)
    await atGrace(store)
    write(box(), 'Called')
    fireEvent.click(addButton())
    await waitFor(() => expect(store.sent).toHaveLength(1))
    await goTo('Harry')

    write(box(), 'Called back')
    fireEvent.click(addButton())
    await waitFor(() => expect(added(store, HARRY.id), 'Harry’s notes').toEqual(['Called back']))
    expect(added(store, CUSTOMER.id), 'Grace’s note, still held').toEqual([])
    await waitFor(() => expect(box().value).toBe(''))
    write(box(), 'Called again')
    await answered(store, CUSTOMER.id, 2)

    expect(added(store, CUSTOMER.id)).toEqual(['Called'])
    expect(box().value, 'Harry’s box after Grace’s answer').toBe('Called again')
  })
})
