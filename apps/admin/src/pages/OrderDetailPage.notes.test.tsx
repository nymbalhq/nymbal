import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { addWhile, answered, noteStore, WHILE_ADDING, write } from '@/tests/note-box'
import {
  fakeOrderApi,
  orderIn,
  polyfillRadix,
  refusal,
  renderOrderPage,
  STATUS_LABEL,
} from '@/tests/order-page'

// The order page against a fake admin API: the Order Note panel over each shape of shopper text in the order's `notes`
// column, beside the Notes tab the notes route feeds; an order's lines where imported lines share a variant id; and the
// box that adds a note, while its note is being added and on a move to another order.

const SHOPPER = 'Leave it with the neighbour at number 3'
const AT = '2026-11-01T10:00:00.000Z'

const unwritten = () => refusal(500, 'test.unexpected', 'no write expected')

beforeAll(polyfillRadix)

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const PANEL = 'Order Note'
const BADGE = 'admin-order-status-badge'
const NOTES_TAB = 'admin-order-notes'
const EMPTY = 'No notes yet.'

/** The text of each paragraph in the Notes tab: one per listed note, or the empty state. */
function listedNotes(): string[] {
  const tab = screen.queryByTestId(NOTES_TAB)
  return tab === null ? [] : [...tab.querySelectorAll('p')].map((p) => p.textContent ?? '')
}

/** The page for an order placed with `notes`, the notes route answering it as the customer's one entry. */
async function pageOf(notes: string) {
  const order = { ...orderIn('shipped'), notes }
  fakeOrderApi(order, unwritten, {
    notes: noteStore({ [order.id]: [{ body: notes, actor: 'customer', at: order.createdAt }] }),
  })
  const view = renderOrderPage(order)
  const badge = await screen
    .findByTestId(BADGE, undefined, { timeout: 5000 })
    .then((node) => node.textContent)
    .catch(() => null)
  const listed = await waitFor(() => {
    const seen = listedNotes()
    if (seen.length === 0 || seen[0] === EMPTY) throw new Error('the notes have not loaded')
    return seen
  }).catch(() => listedNotes())
  const heading = screen.queryByText(PANEL)
  const seen = {
    badge,
    panel: heading === null ? null : heading.parentElement!.querySelector('p')!.textContent,
    listed,
  }
  view.unmount()
  vi.unstubAllGlobals()
  return seen
}

describe('the Order Note panel', () => {
  it('AC-3: whatever text the shopper placed the order with, JSON or plain, the Order Note panel holds exactly that text, the status badge renders, and the Notes tab lists the one customer note', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const cases = [
      '[null]',
      '[]',
      '[{"actor":"customer","body":{"a":1}}]',
      JSON.stringify([
        { body: 'Refund agreed', actor: 'admin:u-1', at: AT },
        { body: SHOPPER, actor: 'customer', at: AT },
        { body: 'Tracking was not registered', actor: 'system', at: AT },
      ]),
      SHOPPER,
    ]

    const seen: unknown[] = []
    for (const notes of cases) seen.push(await pageOf(notes))

    expect(seen).toEqual(
      cases.map((notes) => ({ badge: STATUS_LABEL.shipped, panel: notes, listed: [notes] })),
    )
  }, 60_000)
})

describe('an order’s lines', () => {
  it('AC-17: an order with two lines of variantId unknown renders both, and React reports no duplicate key', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const order = orderIn('shipped')
    const [line] = order.lineItems
    const shared = { ...line!, variantId: 'unknown' }
    const twoLines = {
      ...order,
      lineItems: [
        { ...shared, productName: 'First import' },
        { ...shared, productName: 'Second import' },
      ],
    }
    fakeOrderApi(twoLines, unwritten)

    renderOrderPage(twoLines)
    await screen.findByTestId('admin-order-status-badge', undefined, { timeout: 5000 })

    await waitFor(() =>
      expect(screen.getAllByText(/import$/).map((n) => n.textContent)).toEqual([
        'First import',
        'Second import',
      ]),
    )
    const keyWarnings = consoleError.mock.calls
      .map((call) => call.map(String).join(' '))
      .filter((text) => text.includes('same key'))
    expect(keyWarnings).toEqual([])
  })
})

const A = orderIn('confirmed', { id: 'o-a', orderNumber: 'NYM-2001' })
const B = orderIn('confirmed', { id: 'o-b', orderNumber: 'NYM-2002' })

const notesTab = () => within(screen.getByTestId(NOTES_TAB))
const box = () => notesTab().getByRole<HTMLTextAreaElement>('textbox')
const addButton = () => notesTab().getByRole('button', { name: 'Add note' })
const cmdEnter = () =>
  new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true })
const aTurn = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)))

describe('text typed while an order’s note is being added', () => {
  // Kills: the answer emptying the box of words typed after the note was sent; or the sent note, typed with spaces
  // around it, left in the box and added twice.
  it('AC-7: once the note is answered, an untouched box is empty, text added after the note stays alone and a rewritten box stays whole; the next Add posts only that', async () => {
    const seen: unknown[] = []
    for (const during of WHILE_ADDING) {
      const store = noteStore()
      fakeOrderApi(A, unwritten, { notes: store })
      const view = renderOrderPage(A)
      await screen.findByTestId(NOTES_TAB, undefined, { timeout: 5000 })
      seen.push({
        what: during.what,
        ...(await addWhile(store, A.id, { box, add: addButton }, during)),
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

  // Kills: a press with no check for a note in flight, so two presses, or Cmd+Enter while the first is open, add it twice.
  it('AC-7: with a note being added, a second click and Cmd+Enter send nothing, before the page has rendered again and after; one note is stored', async () => {
    const store = noteStore()
    store.hold(A.id)
    fakeOrderApi(A, unwritten, { notes: store })
    renderOrderPage(A)
    await screen.findByTestId(NOTES_TAB, undefined, { timeout: 5000 })
    write(box(), 'Rang her')

    act(() => {
      addButton().click()
      addButton().click()
      box().dispatchEvent(cmdEnter())
    })
    await aTurn()
    write(box(), 'Rang her twice')
    fireEvent.click(addButton())
    fireEvent(box(), cmdEnter())
    await aTurn()

    expect(store.sent).toEqual([{ id: A.id, body: 'Rang her' }])
    await answered(store, A.id)
    expect(store.of(A.id).map((n) => n.body)).toEqual(['Rang her'])
    await waitFor(() => expect(listedNotes()).toContain('Rang her'))
  })
})

describe('an order’s unsent note across the panel’s tabs', () => {
  // Kills: the box's text held inside the Notes tab, which unmounts while Timeline is open, so a half-typed note is
  // gone on the way back.
  it('a note typed and not sent is still in the box after a visit to Timeline, and Add then posts it once', async () => {
    const store = noteStore()
    fakeOrderApi(A, unwritten, { notes: store })
    const user = userEvent.setup()
    renderOrderPage(A)
    await screen.findByTestId(NOTES_TAB, undefined, { timeout: 5000 })
    write(box(), 'Half a note')

    await user.click(screen.getByTestId('admin-order-tab-timeline'))
    await user.click(screen.getByRole('tab', { name: /Notes/ }))

    expect(box().value, 'the box after Timeline and back').toBe('Half a note')
    fireEvent.click(addButton())
    await waitFor(() => expect(store.of(A.id).map((n) => n.body)).toEqual(['Half a note']))
    expect(store.sent).toEqual([{ id: A.id, body: 'Half a note' }])
    await waitFor(() => expect(box().value).toBe(''))
  })
})

describe('an order’s note box belongs to that order', () => {
  /** Opens B, so that it is cached, then moves to A. */
  async function atA(store: ReturnType<typeof noteStore>) {
    fakeOrderApi(A, unwritten, { notes: store, others: [B] })
    renderOrderPage(B, [A, B])
    await waitFor(() => expect(listedNotes()).toContain('On B'), { timeout: 5000 })
    fireEvent.click(screen.getByRole('link', { name: `Go to ${A.orderNumber}` }))
    await waitFor(() => expect(listedNotes()).toContain('On A'), { timeout: 5000 })
  }
  const toB = async () => {
    fireEvent.click(screen.getByRole('link', { name: `Go to ${B.orderNumber}` }))
    await waitFor(() => expect(listedNotes()).toContain('On B'))
  }
  const seeded = () =>
    noteStore({
      [A.id]: [{ body: 'On A', actor: 'system', at: AT }],
      [B.id]: [{ body: 'On B', actor: 'system', at: AT }],
    })
  const added = (store: ReturnType<typeof noteStore>, id: string) =>
    store
      .of(id)
      .slice(1)
      .map((n) => n.body)

  // Kills: one box for every order, so a note typed for A is saved on B.
  it('AC-11: a note typed for A and not sent is not in the box of B, already cached, after a move there; B’s Add posts only what was typed for B', async () => {
    const store = seeded()
    await atA(store)
    write(box(), 'Called')
    await toB()

    expect(box().value, 'B’s box').toBe('')
    write(box(), 'Parcel found')
    fireEvent.click(addButton())
    await waitFor(() => expect(added(store, B.id)).toEqual(['Parcel found']))
    expect(store.sent).toEqual([{ id: B.id, body: 'Parcel found' }])
  })

  // Kills: a box only emptied on the move: A's note in flight then holds B's Add, and its answer cuts B's text.
  it('AC-11: with A’s note still being added, B’s Add sends at once, and A’s answer leaves B’s box as typed', async () => {
    const store = seeded()
    store.hold(A.id)
    await atA(store)
    write(box(), 'Called')
    fireEvent.click(addButton())
    await waitFor(() => expect(store.sent).toHaveLength(1))
    await toB()

    write(box(), 'Called back')
    fireEvent.click(addButton())
    await waitFor(() => expect(added(store, B.id), 'B’s notes').toEqual(['Called back']))
    expect(added(store, A.id), 'A’s note, still held').toEqual([])
    await waitFor(() => expect(box().value).toBe(''))
    write(box(), 'Called again')
    await answered(store, A.id, 2)

    expect(added(store, A.id)).toEqual(['Called'])
    expect(box().value, 'B’s box after A’s answer').toBe('Called again')
  })
})
