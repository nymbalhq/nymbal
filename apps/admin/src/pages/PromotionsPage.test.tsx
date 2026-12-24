import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import fc from 'fast-check'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { formatMoney, parseMoney, toMoneyInput } from '@/lib/money'
import { toPercentInput } from '@/lib/percent'
import { polyfillRadix } from '@/tests/order-page'
import { renderWithProviders } from '@/tests/render'
import type { AdminPromotion } from '@/types'
import { PromotionsPage } from './PromotionsPage'

// The promotions page against a fake admin API (fetch stubbed): `GET /api/admin/me` names the store's currency,
// `GET /api/admin/promotions` answers the promotions it holds, a POST creates one, a PATCH merges its body over the
// stored one (a field left out is kept, a null clears it), and a DELETE removes one no order has used. Both writes keep
// only the kind's own amount and refuse a fixed amount or a minimum with no currency. A write takes the next of the
// test's answers (applied when none is left) and waits while the test holds it. `elsewhere` changes a row as another
// person would, with nothing told to the page.
//
// The browser's zone is Asia/Kolkata (UTC+5:30) for the file, so a time shown or sent in UTC instead of local time
// reads differently from the local one.

const AT = '2026-11-20T10:00:00.000Z'
const ZONE = 'Asia/Kolkata'
const KEY_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/
const IN_USE = 'A promotion an order has used cannot be deleted'

type Answer =
  | { kind: 'applied' }
  | { kind: 'refused'; status: number; code: string; message: string }

interface Sent {
  method: string
  path: string
  query: URLSearchParams
  body: unknown
  key: string | null
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

function promotion(
  over: Partial<AdminPromotion> & Pick<AdminPromotion, 'id' | 'code'>,
): AdminPromotion {
  return {
    kind: 'percent',
    percentBps: 1000,
    amountOffMinor: null,
    currency: null,
    minimumSubtotalMinor: null,
    expiresAt: null,
    usageCap: null,
    active: true,
    createdAt: AT,
    updatedAt: AT,
    usedCount: 0,
    ...over,
  }
}

/** What the server stores of a promotion's fields, or the sentence it refuses them with. */
function accepted(p: AdminPromotion): AdminPromotion | string {
  const { kind, percentBps, amountOffMinor, currency, minimumSubtotalMinor } = p
  if (kind === 'percent' && (percentBps === null || percentBps < 1 || percentBps > 9999)) {
    return 'percentBps is 1 to 9999'
  }
  if (kind === 'fixed' && (amountOffMinor === null || amountOffMinor <= 0)) {
    return 'amountOffMinor is above 0'
  }
  if (kind === 'fixed' && currency === null) return 'a fixed promotion needs a currency'
  if (minimumSubtotalMinor !== null && currency === null) return 'a minimum needs a currency'
  return {
    ...p,
    percentBps: kind === 'percent' ? percentBps : null,
    amountOffMinor: kind === 'fixed' ? amountOffMinor : null,
  }
}

const isWrite = (s: Sent) => s.method !== 'GET' && s.path.startsWith('/api/admin/promotions')

/**
 * The admin API holding `seed` in a store of `currency`. `hold` names the writes that wait for `release`; `redeemed`
 * the ids an order has used, cancelled or not, which the server refuses to delete. As the server does, a key sent again
 * with another request is answered 409 idempotency.key_reused.
 */
function fakeApi(
  seed: AdminPromotion[],
  opts: {
    currency?: string
    answers?: Answer[]
    hold?: (s: Sent) => boolean
    redeemed?: string[]
  } = {},
) {
  let list = [...seed]
  const sent: Sent[] = []
  const held: Array<() => void> = []
  let holding = true
  let listsHeld = false
  const heldLists: Array<() => void> = []
  let writes = 0
  let created = 0
  const requestOfKey = new Map<string, string>()
  vi.stubGlobal('fetch', async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(
      String(input instanceof Request ? input.url : input),
      'http://localhost/admin/',
    )
    const method = (init.method ?? 'GET').toUpperCase()
    const body: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
    const s: Sent = {
      method,
      path: url.pathname,
      query: url.searchParams,
      body,
      key: new Headers(init.headers).get('idempotency-key'),
    }
    sent.push(s)
    if (url.pathname === '/api/csrf') return json({ data: { token: 'csrf-tok' } })
    if (url.pathname === '/api/admin/me') {
      return json({
        data: {
          userId: 'u-admin',
          roles: ['admin'],
          storeName: 'Test Store',
          environment: 'development',
          currency: opts.currency ?? 'GBP',
        },
      })
    }
    if (method === 'GET' && url.pathname === '/api/admin/promotions') {
      if (listsHeld) await new Promise<void>((resolve) => heldLists.push(resolve))
      return json({ data: list })
    }
    if (!isWrite(s)) return json({ data: {} })

    const request = JSON.stringify([method, url.pathname, body])
    if (s.key !== null && (requestOfKey.get(s.key) ?? request) !== request) {
      return json(
        {
          error: {
            code: 'idempotency.key_reused',
            message: 'This Idempotency-Key was used with a different request',
          },
        },
        409,
      )
    }
    if (s.key !== null) requestOfKey.set(s.key, request)
    const answer = opts.answers?.[writes] ?? { kind: 'applied' }
    writes += 1
    if (holding && opts.hold?.(s)) await new Promise<void>((resolve) => held.push(resolve))
    if (answer.kind === 'refused') {
      return json({ error: { code: answer.code, message: answer.message } }, answer.status)
    }
    const one = /^\/api\/admin\/promotions\/([^/]+)$/.exec(url.pathname)
    if (method === 'POST' && url.pathname === '/api/admin/promotions') {
      created += 1
      const fields = body as Partial<AdminPromotion>
      const made = accepted(
        promotion({
          id: `promo-new-${created}`,
          code: String(fields.code),
          percentBps: null,
          ...fields,
          active: fields.active ?? true,
          usedCount: 0,
        }),
      )
      if (typeof made === 'string') {
        return json({ error: { code: 'promotion.invalid', message: made } }, 400)
      }
      list = [made, ...list]
      return json({ data: made }, 201)
    }
    if (method === 'PATCH' && one) {
      const id = decodeURIComponent(one[1]!)
      const stored = list.find((p) => p.id === id)
      if (stored === undefined) {
        return json({ error: { code: 'promotion.not_found', message: `No promotion ${id}` } }, 404)
      }
      const kept = Object.fromEntries(
        Object.entries(body as Record<string, unknown>).filter(([, v]) => v !== undefined),
      )
      const updated = accepted({ ...stored, ...kept, updatedAt: AT })
      if (typeof updated === 'string') {
        return json({ error: { code: 'promotion.invalid', message: updated } }, 400)
      }
      list = list.map((p) => (p.id === id ? updated : p))
      return json({ data: updated })
    }
    if (method === 'DELETE' && one) {
      const id = decodeURIComponent(one[1]!)
      if (opts.redeemed?.includes(id)) {
        return json({ error: { code: 'promotion.in_use', message: IN_USE } }, 409)
      }
      list = list.filter((p) => p.id !== id)
      return json({ data: { ok: true } })
    }
    return json({ data: {} })
  })
  return {
    sent,
    /** The writes to the promotions routes, in the order sent. */
    writes: () => sent.filter(isWrite),
    /** The writes of one method, as [path, body]. */
    of: (method: string) => sent.filter((s) => isWrite(s) && s.method === method),
    listGets: () => sent.filter((s) => s.method === 'GET' && s.path === '/api/admin/promotions'),
    /** The row as the server holds it now. */
    stored: (id: string) => list.find((p) => p.id === id),
    /** Another person's change to a row: stored, and not told to the page. */
    elsewhere: (id: string, changes: Partial<AdminPromotion>) => {
      list = list.map((p) => (p.id === id ? { ...p, ...changes } : p))
    },
    release: () => {
      holding = false
      held.splice(0).forEach((open) => open())
    },
    /** From now on each read of the list waits for `releaseLists`. */
    holdLists: () => {
      listsHeld = true
    },
    releaseLists: () => {
      listsHeld = false
      heldLists.splice(0).forEach((open) => open())
    },
  }
}

const aTurn = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
const two = (n: number) => String(n).padStart(2, '0')
/** An instant as a `datetime-local` value in the browser's zone. */
const localInput = (iso: string): string => {
  const d = new Date(iso)
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}T${two(d.getHours())}:${two(d.getMinutes())}`
}
/** An instant's hours and minutes in the browser's zone, and in UTC. */
const localClock = (iso: string) => {
  const d = new Date(iso)
  return `${two(d.getHours())}:${two(d.getMinutes())}`
}
const utcClock = (iso: string) => iso.slice(11, 16)
/** A sentence, with or without a closing full stop. */
const sentence = (text: string) =>
  new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.?$`)

function renderPage() {
  return renderWithProviders(<PromotionsPage />, { initialPath: '/promotions', dataRouter: true })
}

const rowOf = (id: string) =>
  screen.findByTestId(`admin-promotions-row-${id}`, undefined, { timeout: 5000 })
const stateOf = (id: string) => screen.getByTestId(`admin-promotions-state-${id}`)
const toggleOf = (id: string) => screen.getByTestId(`admin-promotions-toggle-${id}`)
const editOf = (id: string) => screen.getByTestId(`admin-promotions-edit-${id}`)
const deleteOf = (id: string) => screen.getByTestId(`admin-promotions-delete-${id}`)
const field = (name: string) => screen.getByTestId(`admin-promotion-${name}`) as HTMLInputElement
const text = (el: Element | null) => el?.textContent?.trim() ?? ''

/** The texts of a table row's cells. */
const cellsOf = (row: HTMLElement): string[] =>
  [...within(row).queryAllByRole('rowheader'), ...within(row).queryAllByRole('cell')].map(text)

/** Opens the New dialog once the session's currency and the list are in. */
async function openNew(user: ReturnType<typeof userEvent.setup>, api: ReturnType<typeof fakeApi>) {
  await waitFor(() =>
    expect(
      api.sent.some((s) => s.path === '/api/admin/me'),
      'the session read',
    ).toBe(true),
  )
  const button = await screen.findByTestId('admin-promotions-new', undefined, { timeout: 5000 })
  await waitFor(() => expect(button).toBeEnabled())
  await user.click(button)
  return screen.findByTestId('admin-promotion-dialog')
}

/** Picks a kind on the kind control: a native select, or a group whose options are labelled by their text. */
async function chooseKind(
  user: ReturnType<typeof userEvent.setup>,
  label: 'Percent' | 'Fixed amount',
) {
  const kind = screen.getByTestId('admin-promotion-kind')
  if (kind instanceof HTMLSelectElement) {
    const option = [...kind.options].find((o) => text(o) === label)
    expect(option, `the kind select offers ${label}`).toBeInstanceOf(HTMLOptionElement)
    await user.selectOptions(kind, option!)
  } else {
    await user.click(within(kind).getByText(label, { exact: true }))
  }
}

async function typeInto(user: ReturnType<typeof userEvent.setup>, name: string, value: string) {
  const input = field(name)
  await user.clear(input)
  if (value !== '') await user.type(input, value)
}

/** Sets a control's whole value at once. */
const put = (name: string, value: string) => fireEvent.change(field(name), { target: { value } })

async function openEdit(user: ReturnType<typeof userEvent.setup>, id: string) {
  await rowOf(id)
  await user.click(editOf(id))
  await screen.findByTestId('admin-promotion-dialog')
}

const dialogGone = () =>
  waitFor(() => expect(screen.queryByTestId('admin-promotion-dialog'), 'the dialog').toBeNull())
const resultText = () => text(screen.queryByTestId('admin-promotions-result'))

/** A `datetime-local` value, as the browser's picker sets it. */
const setExpires = (value: string) => fireEvent.change(field('expires'), { target: { value } })

interface Form {
  code: string
  kind: 'Percent' | 'Fixed amount'
  value: string
  minimum?: string
  expires?: string
  cap?: string
}

async function fillForm(user: ReturnType<typeof userEvent.setup>, form: Form) {
  await typeInto(user, 'code', form.code)
  await chooseKind(user, form.kind)
  await typeInto(user, 'value', form.value)
  if (form.minimum !== undefined) await typeInto(user, 'minimum', form.minimum)
  if (form.expires !== undefined) setExpires(form.expires)
  if (form.cap !== undefined) await typeInto(user, 'cap', form.cap)
}

const original = process.env.TZ

beforeAll(() => {
  polyfillRadix()
  process.env.TZ = ZONE
})

afterAll(() => {
  if (original === undefined) delete process.env.TZ
  else process.env.TZ = original
})

afterEach(() => {
  vi.unstubAllGlobals()
})

// A percent code; a fixed code with a minimum, an expiry and a cap; and one of each other state.
const TEN = promotion({ id: 'promo-ten', code: 'TENOFF', percentBps: 1000 })
const HALF = promotion({ id: 'promo-half', code: 'TWELVEHALF', percentBps: 1250, usedCount: 4 })
const FIVE = promotion({
  id: 'promo-five',
  code: 'FIVEPOUNDS',
  kind: 'fixed',
  percentBps: null,
  amountOffMinor: 500,
  currency: 'GBP',
  minimumSubtotalMinor: 3000,
  expiresAt: '2099-06-15T18:45:00.000Z',
  usageCap: 10,
  usedCount: 3,
})
const OFF = promotion({
  id: 'promo-off',
  code: 'SWITCHEDOFF',
  active: false,
  expiresAt: '2026-01-01T00:00:00.000Z',
})
const GONE = promotion({
  id: 'promo-gone',
  code: 'LASTYEAR',
  expiresAt: '2026-01-01T00:00:00.000Z',
})
const FULL = promotion({ id: 'promo-full', code: 'ALLUSED', usageCap: 5, usedCount: 5 })

describe('a row shows what the code gives, how often it was used and whether it works', () => {
  // Kills: amounts shown in minor units ("500"), basis points shown as the percent ("1000%"), the expiry in UTC, the
  // cap left out of the uses, or a state that does not follow the engine's order.
  it('AC-3: rows show "10%" / "12.5%" / "£5.00 off", "None" / "£30.00", "Never" / the expiry in local time, "0" / "3 of 10", and Active, Inactive, Expired or Used up', async () => {
    fakeApi([TEN, HALF, FIVE, OFF, GONE, FULL])
    renderPage()

    const ten = cellsOf(await rowOf(TEN.id))
    const five = cellsOf(await rowOf(FIVE.id))
    const half = cellsOf(await rowOf(HALF.id))
    await waitFor(() =>
      expect(cellsOf(screen.getByTestId(`admin-promotions-row-${FIVE.id}`))).toContain(
        `${formatMoney(500, 'GBP')} off`,
      ),
    )

    expect(ten, 'the percent row').toEqual(
      expect.arrayContaining(['TENOFF', '10%', 'None', 'Never', '0']),
    )
    expect(half, 'a percent with a fraction').toEqual(expect.arrayContaining(['12.5%', '4']))
    expect(five, 'the fixed row').toEqual(
      expect.arrayContaining([
        'FIVEPOUNDS',
        `${formatMoney(500, 'GBP')} off`,
        formatMoney(3000, 'GBP'),
        '3 of 10',
      ]),
    )
    const expiry = five.filter((c) => c.includes(localClock(FIVE.expiresAt!)))
    expect(
      expiry,
      `the fixed row's expiry at ${localClock(FIVE.expiresAt!)} local: ${JSON.stringify(five)}`,
    ).toHaveLength(1)
    expect(expiry[0], 'the expiry in local time, not UTC').not.toContain(utcClock(FIVE.expiresAt!))
    expect(expiry[0], 'the local year').toContain(String(new Date(FIVE.expiresAt!).getFullYear()))
    expect(
      five.some((c) => c === '500' || c === '3000'),
      'minor units shown',
    ).toBe(false)

    expect([TEN, FIVE, OFF, GONE, FULL].map((p) => text(stateOf(p.id)))).toEqual([
      'Active',
      'Active',
      'Inactive',
      'Expired',
      'Used up',
    ])
    expect(screen.queryByText('No promotions yet.')).toBeNull()
  })

  // Kills: an empty store that renders a blank table.
  it('AC-3: an empty answer shows "No promotions yet." and no row', async () => {
    const api = fakeApi([])
    renderPage()

    await waitFor(() => expect(api.listGets().length, 'list reads').toBeGreaterThan(0))
    const empty = await screen.findByText('No promotions yet.', undefined, { timeout: 5000 })
    expect(text(empty)).toBe('No promotions yet.')
    expect(screen.queryAllByTestId(/^admin-promotions-row-/)).toEqual([])
  })
})

describe('a new code is sent as typed', () => {
  // Kills: a percent sent as 12.5 or by a float multiply; a field left out instead of null; active not defaulted.
  it('AC-4: a percent code "12.5" with nothing else sends one POST with percentBps 1250 and every other field null, active true; the result reads "Created <code>"', async () => {
    const api = fakeApi([TEN])
    const user = userEvent.setup()
    renderPage()
    await rowOf(TEN.id)
    await openNew(user, api)

    await fillForm(user, { code: 'SPRING-12', kind: 'Percent', value: '12.5' })
    await user.click(field('save'))

    const result = await screen.findByTestId('admin-promotions-result', undefined, {
      timeout: 5000,
    })
    await waitFor(() => expect(text(result)).toBe('Created SPRING-12'))
    expect(result).toHaveAttribute('role', 'status')
    expect(api.writes().map((w) => [w.method, w.path, w.body])).toEqual([
      [
        'POST',
        '/api/admin/promotions',
        {
          code: 'SPRING-12',
          kind: 'percent',
          percentBps: 1250,
          amountOffMinor: null,
          currency: null,
          minimumSubtotalMinor: null,
          expiresAt: null,
          usageCap: null,
          active: true,
        },
      ],
    ])
  })

  // Kills: a minimum sent with no currency (the server refuses it); an expiry read as UTC; a cap sent as text.
  it('AC-4: a fixed code with a minimum, an expiry and a cap in GBP sends the amounts parseMoney reads, currency GBP, the typed local time as its ISO instant and the cap as a number', async () => {
    const api = fakeApi([TEN])
    const user = userEvent.setup()
    renderPage()
    await rowOf(TEN.id)
    await openNew(user, api)
    const typed = '2026-12-31T23:30'

    await fillForm(user, {
      code: 'WINTER5',
      kind: 'Fixed amount',
      value: '5',
      minimum: '30',
      expires: typed,
      cap: '10',
    })
    await user.click(field('save'))

    await waitFor(() => expect(api.of('POST')).toHaveLength(1))
    const instant = new Date(typed).toISOString()
    expect(instant, 'the local time differs from the same digits in UTC').not.toBe(
      `${typed}:00.000Z`,
    )
    expect(api.of('POST')[0]!.body).toEqual({
      code: 'WINTER5',
      kind: 'fixed',
      percentBps: null,
      amountOffMinor: parseMoney('5', 'GBP'),
      currency: 'GBP',
      minimumSubtotalMinor: parseMoney('30', 'GBP'),
      expiresAt: instant,
      usageCap: 10,
      active: true,
    })
    await waitFor(() =>
      expect(text(screen.getByTestId('admin-promotions-result'))).toBe('Created WINTER5'),
    )
  })

  // Kills: the currency sent only for a fixed code, so a percent code with a minimum is refused.
  it('AC-4: a percent code with a minimum also sends currency GBP and the minimum in minor units', async () => {
    const api = fakeApi([TEN])
    const user = userEvent.setup()
    renderPage()
    await rowOf(TEN.id)
    await openNew(user, api)

    await fillForm(user, { code: 'OVER20', kind: 'Percent', value: '15', minimum: '20' })
    await user.click(field('save'))

    await waitFor(() => expect(api.of('POST')).toHaveLength(1))
    expect(api.of('POST')[0]!.body).toMatchObject({
      kind: 'percent',
      percentBps: 1500,
      amountOffMinor: null,
      currency: 'GBP',
      minimumSubtotalMinor: parseMoney('20', 'GBP'),
    })
  })

  // Kills: an amount multiplied by 100 whatever the currency: 500 JPY sent as 50000.
  it('AC-4: in JPY, "500" sends amountOffMinor 500 and currency JPY', async () => {
    const api = fakeApi([TEN], { currency: 'JPY' })
    const user = userEvent.setup()
    renderPage()
    await rowOf(TEN.id)
    await openNew(user, api)

    await fillForm(user, { code: 'YEN500', kind: 'Fixed amount', value: '500' })
    await user.click(field('save'))

    await waitFor(() => expect(api.of('POST')).toHaveLength(1))
    expect(api.of('POST')[0]!.body).toMatchObject({
      kind: 'fixed',
      amountOffMinor: 500,
      currency: 'JPY',
    })
  })

  // Kills: a fixed exponent of 2 (KWD's 3 digits or JPY's none read wrong), or a float multiply between field and body.
  it('AC-4: property: in GBP, JPY and KWD, a fixed amount typed as toMoneyInput gives of n minor units is sent as amountOffMinor n in the store currency', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('GBP', 'JPY', 'KWD'),
        fc.integer({ min: 1, max: 5_000_000 }),
        async (currency, minor) => {
          const api = fakeApi([TEN], { currency })
          const user = userEvent.setup()
          const { unmount } = renderPage()
          try {
            await rowOf(TEN.id)
            await openNew(user, api)
            const typed = toMoneyInput(minor, currency)
            await fillForm(user, { code: 'ANYAMOUNT', kind: 'Fixed amount', value: typed })
            await user.click(field('save'))

            await waitFor(() => expect(api.of('POST')).toHaveLength(1))
            const body = api.of('POST')[0]!.body as { amountOffMinor: number; currency: string }
            expect(
              { amountOffMinor: body.amountOffMinor, currency: body.currency },
              `"${typed}" ${currency}`,
            ).toEqual({
              amountOffMinor: minor,
              currency,
            })
          } finally {
            unmount()
            vi.unstubAllGlobals()
          }
        },
      ),
      // Each run renders the page; a failing one is reported as found, not shrunk through more renders.
      { numRuns: 6, endOnFailure: true },
    )
  }, 30_000)
})

const UNREADABLE: Array<{ what: string; form: Form; says: string }> = [
  {
    what: '"abc" as a percent',
    form: { code: 'BAD1', kind: 'Percent', value: 'abc' },
    says: 'Enter a percent between 0.01 and 99.99',
  },
  {
    what: '"0" as a percent',
    form: { code: 'BAD2', kind: 'Percent', value: '0' },
    says: 'Enter a percent between 0.01 and 99.99',
  },
  {
    what: '"100" as a percent',
    form: { code: 'BAD3', kind: 'Percent', value: '100' },
    says: 'Enter a percent between 0.01 and 99.99',
  },
  {
    what: '"1.999" as a GBP amount',
    form: { code: 'BAD4', kind: 'Fixed amount', value: '1.999' },
    says: 'Enter an amount in GBP',
  },
  {
    what: '"0" as a cap',
    form: { code: 'BAD5', kind: 'Percent', value: '10', cap: '0' },
    says: 'Enter a whole number of uses, 1 or more',
  },
  {
    what: '"2.5" as a cap',
    form: { code: 'BAD6', kind: 'Percent', value: '10', cap: '2.5' },
    says: 'Enter a whole number of uses, 1 or more',
  },
]

describe('a value the page or the server refuses is said in the dialog', () => {
  // Kills: an unreadable value sent anyway (the server's sentence about basis points), or the dialog closed on it.
  it.each(UNREADABLE)(
    'AC-5: $what shows "$says" in the dialog’s alert and sends nothing',
    async ({ form, says }) => {
      const api = fakeApi([TEN])
      const user = userEvent.setup()
      renderPage()
      await rowOf(TEN.id)
      await openNew(user, api)

      await fillForm(user, form)
      await user.click(field('save'))

      const alert = await screen.findByTestId('admin-promotion-error', undefined, { timeout: 5000 })
      await waitFor(() => expect(text(alert)).toMatch(sentence(says)))
      await aTurn()
      expect(alert).toHaveAttribute('role', 'alert')
      expect(api.writes(), 'writes sent').toEqual([])
      expect(screen.queryByTestId('admin-promotion-dialog'), 'the dialog').not.toBeNull()
    },
  )

  // Kills: a refusal that closes the dialog, loses what was typed, leaves Save disabled, or reports a code made.
  it.each([
    { status: 400, code: 'promotion.invalid', message: 'a minimum needs a currency' },
    { status: 409, code: 'promotion.code_taken', message: 'The code SUMMER10 is taken' },
  ])(
    'AC-5: a $status $code answer shows the server’s message in the dialog’s alert; the dialog stays open with what was typed and Save is enabled again',
    async ({ status, code, message }) => {
      const api = fakeApi([TEN], { answers: [{ kind: 'refused', status, code, message }] })
      const user = userEvent.setup()
      renderPage()
      await rowOf(TEN.id)
      await openNew(user, api)

      await fillForm(user, { code: 'SUMMER10', kind: 'Percent', value: '10', cap: '3' })
      await user.click(field('save'))

      const alert = await screen.findByTestId('admin-promotion-error', undefined, { timeout: 5000 })
      await waitFor(() => expect(text(alert)).toBe(message))
      await waitFor(() => expect(field('save')).toBeEnabled())
      expect(alert).toHaveAttribute('role', 'alert')
      expect(api.of('POST')).toHaveLength(1)
      expect(screen.queryByTestId('admin-promotion-dialog'), 'the dialog').not.toBeNull()
      expect([field('code').value, field('value').value, field('cap').value]).toEqual([
        'SUMMER10',
        '10',
        '3',
      ])
      expect(text(screen.queryByTestId('admin-promotions-result')), 'an outcome line').not.toMatch(
        /^Created/,
      )
    },
  )

  // Kills: a dialog that Escape closes while its POST is open, so the server's refusal lands in no dialog, the page says
  // nothing and the merchant believes the code exists.
  it('AC-5: Escape while the POST is open keeps the dialog and its Cancel is disabled; the 409 promotion.code_taken that follows shows in the dialog’s alert with what was typed, and nothing reads "Created"', async () => {
    const message = 'The code SUMMER10 is taken'
    const api = fakeApi([TEN], {
      hold: (s) => s.method === 'POST',
      answers: [{ kind: 'refused', status: 409, code: 'promotion.code_taken', message }],
    })
    const user = userEvent.setup()
    renderPage()
    await rowOf(TEN.id)
    await openNew(user, api)
    await fillForm(user, { code: 'SUMMER10', kind: 'Percent', value: '10' })

    await user.click(field('save'))
    await waitFor(() => expect(api.of('POST')).toHaveLength(1))
    await user.keyboard('{Escape}')
    await aTurn()

    const dialog = screen.queryByTestId('admin-promotion-dialog')
    expect(dialog, 'the dialog after Escape').not.toBeNull()
    expect(within(dialog!).getByRole('button', { name: 'Cancel' })).toBeDisabled()
    await act(async () => {
      api.release()
    })
    const alert = await screen.findByTestId('admin-promotion-error', undefined, { timeout: 5000 })
    await waitFor(() => expect(text(alert)).toBe(message))
    expect(field('code').value).toBe('SUMMER10')
    expect(api.of('POST')).toHaveLength(1)
    expect(text(screen.queryByTestId('admin-promotions-result')), 'an outcome line').not.toMatch(
      /^Created/,
    )
  })

  // Kills: a Cancel live while the POST is open, so that save's answer closes a dialog opened after it and loses what
  // was typed there.
  it('AC-5: Cancel and the close button while the POST is open keep the dialog with what was typed; once answered it closes and the result reads "Created <code>"', async () => {
    const api = fakeApi([TEN], { hold: (s) => s.method === 'POST' })
    const user = userEvent.setup()
    renderPage()
    await rowOf(TEN.id)
    const dialog = await openNew(user, api)
    await fillForm(user, { code: 'ONCE10', kind: 'Percent', value: '10' })

    await user.click(field('save'))
    await waitFor(() => expect(api.of('POST')).toHaveLength(1))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
    await aTurn()

    expect(screen.queryByTestId('admin-promotion-dialog'), 'the dialog after Cancel').not.toBeNull()
    expect(field('code').value).toBe('ONCE10')
    await act(async () => {
      api.release()
    })
    await waitFor(() =>
      expect(text(screen.getByTestId('admin-promotions-result'))).toBe('Created ONCE10'),
    )
    expect(screen.queryByTestId('admin-promotion-dialog'), 'the dialog once answered').toBeNull()
    expect(api.of('POST')).toHaveLength(1)
  })
})

describe('one click is one command', () => {
  // Kills: a second Save, or the form submitted again, while the POST is open making a second POST, which the server
  // answers "The code X is taken" over a create that worked.
  it('AC-6: Save clicked, the POST held open, Save clicked again and the form submitted again send one POST in all; once answered the result reads "Created <code>" and no error shows', async () => {
    const api = fakeApi([TEN], { hold: (s) => s.method === 'POST' })
    const user = userEvent.setup()
    renderPage()
    await rowOf(TEN.id)
    await openNew(user, api)
    await fillForm(user, { code: 'ONCE10', kind: 'Percent', value: '10' })

    await user.click(field('save'))
    await waitFor(() => expect(api.of('POST')).toHaveLength(1))
    fireEvent.click(field('save'))
    fireEvent.submit(field('save').closest('form')!)
    await aTurn()

    expect(api.of('POST'), 'POSTs while the first is open').toHaveLength(1)
    await act(async () => {
      api.release()
    })
    await waitFor(() =>
      expect(text(screen.getByTestId('admin-promotions-result'))).toBe('Created ONCE10'),
    )
    expect(api.of('POST'), 'POSTs in all').toHaveLength(1)
    expect(text(screen.queryByTestId('admin-promotion-error')), 'the dialog’s alert').toBe('')
    expect(text(screen.queryByTestId('admin-promotions-error')), 'the page’s alert').toBe('')
  })

  // Kills: one hook-level key shared by every row (the server answers row B 409 idempotency.key_reused), a shared
  // in-flight flag that disables or re-enables every row together, or a second PATCH from a click while one is open.
  it('AC-6: with row A’s Switch off held open, A sends one PATCH { active: false } and its buttons are disabled; row B’s Switch off stays live, sends its own PATCH under a different key, and B then reads Inactive', async () => {
    const A = promotion({ id: 'promo-a', code: 'ROWA' })
    const B = promotion({ id: 'promo-b', code: 'ROWB' })
    const api = fakeApi([A, B], {
      hold: (s) => s.method === 'PATCH' && s.path.endsWith(`/${A.id}`),
    })
    renderPage()
    await rowOf(A.id)
    await rowOf(B.id)
    expect(text(toggleOf(A.id))).toBe('Switch off')

    fireEvent.click(toggleOf(A.id))
    await waitFor(() => expect(api.of('PATCH')).toHaveLength(1))
    await waitFor(() => expect(toggleOf(A.id)).toBeDisabled())
    fireEvent.click(toggleOf(A.id))
    await aTurn()

    expect(
      [editOf(A.id), deleteOf(A.id)].map((b) => (b as HTMLButtonElement).disabled),
      'row A’s Edit and Delete',
    ).toEqual([true, true])
    expect(toggleOf(B.id)).toBeEnabled()
    fireEvent.click(toggleOf(B.id))
    await waitFor(() => expect(text(stateOf(B.id))).toBe('Inactive'))

    const patches = api.of('PATCH').map((p) => [p.path, p.body])
    expect(patches).toEqual([
      [`/api/admin/promotions/${A.id}`, { active: false }],
      [`/api/admin/promotions/${B.id}`, { active: false }],
    ])
    const [keyA, keyB] = api.of('PATCH').map((p) => p.key)
    expect(KEY_PATTERN.test(keyA ?? ''), `row A's key ${keyA}`).toBe(true)
    expect(KEY_PATTERN.test(keyB ?? ''), `row B's key ${keyB}`).toBe(true)
    expect(keyB, 'row B’s key').not.toBe(keyA)
    expect(toggleOf(A.id), 'row A while its PATCH is open').toBeDisabled()
    expect(text(stateOf(A.id))).toBe('Active')
    await waitFor(() =>
      expect(text(screen.getByTestId('admin-promotions-result'))).toBe('Switched off ROWB'),
    )

    await act(async () => {
      api.release()
    })
    await waitFor(() => expect(text(stateOf(A.id))).toBe('Inactive'))
    expect(api.of('PATCH'), 'PATCHes in all').toHaveLength(2)
  })

  // Kills: a row's key kept after its command settles, so Switch on after Switch off reuses it and the server answers
  // 409 idempotency.key_reused.
  it('AC-6: once Switch off has settled, Switch on of the same row is its own command: its PATCH { active: true } carries a new key and the row reads Active again', async () => {
    const A = promotion({ id: 'promo-a', code: 'ROWA' })
    const api = fakeApi([A])
    renderPage()
    await rowOf(A.id)

    fireEvent.click(toggleOf(A.id))
    await waitFor(() => expect(text(stateOf(A.id))).toBe('Inactive'))
    await waitFor(() => expect(toggleOf(A.id)).toBeEnabled())
    expect(text(toggleOf(A.id))).toBe('Switch on')
    fireEvent.click(toggleOf(A.id))

    await waitFor(() =>
      expect(text(screen.getByTestId('admin-promotions-result'))).toBe('Switched on ROWA'),
    )
    await waitFor(() => expect(text(stateOf(A.id))).toBe('Active'))
    expect(api.of('PATCH').map((p) => p.body)).toEqual([{ active: false }, { active: true }])
    const [off, on] = api.of('PATCH').map((p) => p.key)
    expect(on, 'the second command’s key').not.toBe(off)
    expect(text(screen.queryByTestId('admin-promotions-error')), 'the page’s alert').toBe('')
  })

  // Kills: a row released when its PATCH answers while the list is still being read, so it reads Active with Switch off
  // and Edit live, and an Edit opened from it sends active: true back.
  it('AC-6: Switch off with the list read held open: the row’s buttons stay disabled and no outcome shows until the list lands; then the row reads Inactive with Switch on, and the result "Switched off <code>"', async () => {
    const A = promotion({ id: 'promo-a', code: 'ROWA' })
    const api = fakeApi([A])
    renderPage()
    await rowOf(A.id)
    api.holdLists()
    const reads = api.listGets().length

    fireEvent.click(toggleOf(A.id))
    await waitFor(() => expect(api.listGets().length).toBeGreaterThan(reads))
    await aTurn()

    expect(api.of('PATCH').map((p) => p.body)).toEqual([{ active: false }])
    expect(
      [toggleOf, editOf, deleteOf].map((of) => (of(A.id) as HTMLButtonElement).disabled),
      'row A’s buttons while the list is read',
    ).toEqual([true, true, true])
    expect(text(screen.queryByTestId('admin-promotions-result')), 'the outcome line').toBe('')

    await act(async () => {
      api.releaseLists()
    })
    await waitFor(() =>
      expect(text(screen.getByTestId('admin-promotions-result'))).toBe('Switched off ROWA'),
    )
    expect(text(stateOf(A.id))).toBe('Inactive')
    expect(text(toggleOf(A.id))).toBe('Switch on')
    expect(editOf(A.id)).toBeEnabled()
  })

  // Kills: a confirm that sends a DELETE per click.
  it('AC-6: a double-clicked delete confirm sends one DELETE', async () => {
    const A = promotion({ id: 'promo-a', code: 'ROWA' })
    const api = fakeApi([A], { hold: (s) => s.method === 'DELETE' })
    const user = userEvent.setup()
    renderPage()
    await rowOf(A.id)

    await user.click(deleteOf(A.id))
    const confirm = await screen.findByTestId('admin-promotion-delete-confirm')
    act(() => {
      confirm.click()
      confirm.click()
    })
    await waitFor(() => expect(api.of('DELETE')).toHaveLength(1))
    const still = screen.queryByTestId('admin-promotion-delete-confirm')
    if (still !== null) fireEvent.click(still)
    await aTurn()

    expect(api.of('DELETE'), 'DELETEs while the first is open').toHaveLength(1)
    await act(async () => {
      api.release()
    })
    await waitFor(() => expect(screen.queryByTestId(`admin-promotions-row-${A.id}`)).toBeNull())
    expect(api.of('DELETE').map((d) => d.path)).toEqual([`/api/admin/promotions/${A.id}`])
  })

  // Kills: a fresh key per click, so k clicks landing before the re-render are k commands the server cannot fold.
  it('AC-6: property: k clicks of Save or of a row’s Switch off before a re-render all carry one well-formed Idempotency-Key', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('save' as const, 'switch-off' as const),
        fc.integer({ min: 2, max: 6 }),
        async (action, k) => {
          const api = fakeApi([TEN], { hold: (s) => s.method === 'POST' || s.method === 'PATCH' })
          const user = userEvent.setup()
          const { unmount } = renderPage()
          try {
            await rowOf(TEN.id)
            let button: HTMLElement
            if (action === 'save') {
              await openNew(user, api)
              await fillForm(user, { code: 'KCLICKS', kind: 'Percent', value: '10' })
              button = field('save')
            } else {
              button = toggleOf(TEN.id)
            }

            act(() => {
              for (let i = 0; i < k; i += 1) button.click()
            })
            await waitFor(() => expect(api.writes().length).toBeGreaterThan(0))
            await aTurn()

            const keys = api.writes().map((w) => w.key)
            expect(keys.length, `${action} ×${k}: writes`).toBeLessThanOrEqual(k)
            expect(new Set(keys).size, `${action} ×${k}: keys ${JSON.stringify(keys)}`).toBe(1)
            expect(KEY_PATTERN.test(keys[0] ?? ''), `key ${keys[0]}`).toBe(true)
          } finally {
            await act(async () => {
              api.release()
            })
            unmount()
            vi.unstubAllGlobals()
          }
        },
      ),
      // Each run renders the page; a failing one is reported as found, not shrunk through more renders.
      { numRuns: 6, endOnFailure: true },
    )
  }, 40_000)
})

// A percent code and a fixed code, each with a minimum, an expiry and a cap.
const EDIT_CASES = [
  {
    kind: 'percent',
    p: promotion({
      id: 'promo-edit-p',
      code: 'EDITPCT',
      percentBps: 1250,
      currency: 'GBP',
      minimumSubtotalMinor: 2000,
      expiresAt: '2099-03-10T20:10:00.000Z',
      usageCap: 5,
      usedCount: 2,
    }),
    value: '12.5',
  },
  {
    kind: 'fixed',
    p: promotion({
      id: 'promo-edit-f',
      code: 'EDITFIX',
      kind: 'fixed',
      percentBps: null,
      amountOffMinor: 750,
      currency: 'GBP',
      minimumSubtotalMinor: 2000,
      expiresAt: '2099-03-10T20:10:00.000Z',
      usageCap: 5,
      usedCount: 2,
    }),
    value: toMoneyInput(750, 'GBP'),
  },
]

describe('an edit sends what was changed, a cleared field as null', () => {
  // Kills: a form that opens on other values (basis points as the percent, minor units, a UTC expiry); a cleared field
  // left out of the PATCH, so the server keeps the old value and the form lies.
  it.each(EDIT_CASES)(
    'AC-7: Edit of a $kind code opens with its values; clearing the minimum, expiry and cap sends one PATCH holding those three as null and nothing else, and the row then shows "None", "Never" and the bare count',
    async ({ p, value }) => {
      const api = fakeApi([p])
      const user = userEvent.setup()
      renderPage()
      await rowOf(p.id)

      await user.click(editOf(p.id))
      await screen.findByTestId('admin-promotion-dialog')
      expect(
        ['code', 'value', 'minimum', 'expires', 'cap'].map((name) => field(name).value),
        'the form as it opens',
      ).toEqual([
        p.code,
        value,
        toMoneyInput(p.minimumSubtotalMinor!, 'GBP'),
        localInput(p.expiresAt!),
        String(p.usageCap),
      ])

      await typeInto(user, 'minimum', '')
      setExpires('')
      await typeInto(user, 'cap', '')
      await user.click(field('save'))

      await waitFor(() =>
        expect(text(screen.getByTestId('admin-promotions-result'))).toBe(`Saved ${p.code}`),
      )
      expect(api.writes().map((w) => [w.method, w.path, w.body])).toEqual([
        [
          'PATCH',
          `/api/admin/promotions/${p.id}`,
          { minimumSubtotalMinor: null, expiresAt: null, usageCap: null },
        ],
      ])
      await waitFor(() =>
        expect(cellsOf(screen.getByTestId(`admin-promotions-row-${p.id}`))).toEqual(
          expect.arrayContaining(['None', 'Never', String(p.usedCount)]),
        ),
      )
      expect(
        cellsOf(screen.getByTestId(`admin-promotions-row-${p.id}`)).some((c) => c.includes(' of ')),
        'uses still shown against a cap',
      ).toBe(false)
    },
  )
})

describe('a delete is reported as the server answered it', () => {
  // Kills: the page reporting a delete the server refused, or dropping the row before the server answers.
  it('AC-8: Delete of a code an order has used asks "Delete <code>?"; confirmed, the server’s 409 promotion.in_use sentence shows in the page’s alert and the row stays', async () => {
    // Its one use was a cancelled order: not counted in usedCount, still refused by the server.
    const USED = promotion({ id: 'promo-used', code: 'USEDONCE' })
    const api = fakeApi([USED, TEN], { redeemed: [USED.id] })
    const user = userEvent.setup()
    renderPage()
    await rowOf(USED.id)

    await user.click(deleteOf(USED.id))
    const ask = await screen.findByTestId('admin-promotion-delete-dialog')
    expect(ask.textContent ?? '').toContain(`Delete ${USED.code}?`)
    await user.click(screen.getByTestId('admin-promotion-delete-confirm'))

    const alert = await screen.findByTestId('admin-promotions-error', undefined, { timeout: 5000 })
    await waitFor(() => expect(text(alert)).toBe(IN_USE))
    await aTurn()
    expect(alert).toHaveAttribute('role', 'alert')
    expect(api.of('DELETE').map((d) => d.path)).toEqual([`/api/admin/promotions/${USED.id}`])
    expect(
      screen.queryByTestId(`admin-promotions-row-${USED.id}`),
      'the used code’s row',
    ).not.toBeNull()
    expect(text(screen.queryByTestId('admin-promotions-result')), 'an outcome line').not.toMatch(
      /^Deleted/,
    )
  })

  it('AC-8: Delete of an unused code, confirmed, reads the list again; the row leaves and the result reads "Deleted <code>"', async () => {
    const SPARE = promotion({ id: 'promo-spare', code: 'SPARECODE' })
    const api = fakeApi([SPARE, TEN])
    const user = userEvent.setup()
    renderPage()
    await rowOf(SPARE.id)
    const readsBefore = api.listGets().length

    await user.click(deleteOf(SPARE.id))
    const ask = await screen.findByTestId('admin-promotion-delete-dialog')
    expect(ask.textContent ?? '').toContain(`Delete ${SPARE.code}?`)
    await user.click(screen.getByTestId('admin-promotion-delete-confirm'))

    await waitFor(() =>
      expect(text(screen.getByTestId('admin-promotions-result'))).toBe(`Deleted ${SPARE.code}`),
    )
    await waitFor(() => expect(screen.queryByTestId(`admin-promotions-row-${SPARE.id}`)).toBeNull())
    expect(api.listGets().length, 'list reads after the delete').toBeGreaterThan(readsBefore)
    expect(api.of('DELETE').map((d) => d.path)).toEqual([`/api/admin/promotions/${SPARE.id}`])
    expect(screen.queryByTestId(`admin-promotions-row-${TEN.id}`), 'the other row').not.toBeNull()
  })
})

const EXPIRY_REFUSAL =
  'Enter the expiry as a full date and time with a four-digit year, or clear it.'

/** Opens the Edit dialog of `p`, sets its cap to 7 (an edit that leaves the expiry alone), saves, and returns the
 * keys the PATCH named and the expiry then stored. */
async function saveCapOnlyEdit(p: AdminPromotion) {
  const api = fakeApi([p])
  const user = userEvent.setup()
  const { unmount } = renderPage()
  try {
    await openEdit(user, p.id)
    await typeInto(user, 'cap', '7')
    await user.click(field('save'))
    await waitFor(() => expect(resultText()).toBe(`Saved ${p.code}`))
    expect(api.of('PATCH')).toHaveLength(1)
    return {
      sent: Object.keys(api.of('PATCH')[0]!.body as object),
      expiresAt: api.stored(p.id)!.expiresAt,
    }
  } finally {
    unmount()
    vi.unstubAllGlobals()
  }
}

const STORED = (id: string, expiresAt: string) =>
  promotion({ id, code: 'KEEPEXPIRY', expiresAt, usageCap: 5 })

describe('an expiry the merchant did not change is not sent, and stays as stored', () => {
  // Kills: an untouched expiry sent at all, or round-tripped through the minute-long input text, which drops its seconds
  // and milliseconds.
  it('AC-6: property: an edit that leaves the field alone sends no expiresAt, and the stored one keeps its seconds and milliseconds', async () => {
    const minute = 60_000
    await fc.assert(
      fc.asyncProperty(
        fc.integer({
          min: Date.parse('2027-01-01T00:00:00.000Z') / minute,
          max: Date.parse('2099-12-31T23:00:00.000Z') / minute,
        }),
        fc.integer({ min: 0, max: minute - 1 }),
        async (minutes, withinMs) => {
          const stored = new Date(minutes * minute + withinMs).toISOString()
          const saved = await saveCapOnlyEdit(STORED('promo-keep', stored))
          expect(saved, `stored ${stored}`).toEqual({ sent: ['usageCap'], expiresAt: stored })
        },
      ),
      {
        numRuns: 6,
        endOnFailure: true,
        examples: [[Date.parse('2099-03-10T20:10:00.000Z') / minute, 37_123]],
      },
    )
  }, 60_000)

  // Kills: the field's local text parsed back as the first of the two 01:30s, which moves the expiry an hour earlier.
  it('AC-6: in Europe/London, an untouched expiry in the repeated autumn hour is not sent and stays as stored', async () => {
    const stored = '2026-10-25T01:30:00.000Z'
    process.env.TZ = 'Europe/London'
    try {
      const clockGoesBack = new Date('2026-10-25T00:30:00.000Z')
      expect(localInput(clockGoesBack.toISOString()), 'the zone repeats 01:30 that night').toBe(
        localInput(stored),
      )
      const saved = await saveCapOnlyEdit(STORED('promo-autumn', stored))
      expect(saved).toEqual({ sent: ['usageCap'], expiresAt: stored })
    } finally {
      process.env.TZ = ZONE
    }
  }, 20_000)

  // Kills: an untouched expiry past year 9999 read back through `new Date(text)`, which throws before the save.
  it('AC-6: an untouched expiry past year 9999 is not sent and stays as stored', async () => {
    const stored = new Date(Date.UTC(12026, 0, 1, 10, 0, 0)).toISOString()
    expect(stored.startsWith('+012026-'), stored).toBe(true)
    const saved = await saveCapOnlyEdit(STORED('promo-far', stored))
    expect(saved).toEqual({ sent: ['usageCap'], expiresAt: stored })
  }, 20_000)

  // Kills: the stored value sent over a change the merchant made.
  it('AC-6: property: an edit of a four-digit-year expiry to another minute sends the new instant', async () => {
    const minute = 60_000
    await fc.assert(
      fc.asyncProperty(
        fc.integer({
          min: Date.parse('2027-01-01T00:00:00.000Z') / minute,
          max: Date.parse('2099-01-01T00:00:00.000Z') / minute,
        }),
        fc.integer({ min: 0, max: minute - 1 }),
        fc.integer({ min: 1, max: 60 * 24 * 365 }),
        async (minutes, withinMs, laterMinutes) => {
          const stored = new Date(minutes * minute + withinMs).toISOString()
          const typed = localInput(new Date((minutes + laterMinutes) * minute).toISOString())
          const p = STORED('promo-move', stored)
          const api = fakeApi([p])
          const user = userEvent.setup()
          const { unmount } = renderPage()
          try {
            await rowOf(p.id)
            await user.click(editOf(p.id))
            await screen.findByTestId('admin-promotion-dialog')
            setExpires(typed)
            await user.click(field('save'))
            await waitFor(() => expect(api.of('PATCH')).toHaveLength(1))
            const body = api.of('PATCH')[0]!.body as { expiresAt: unknown }
            expect(body.expiresAt, `stored ${stored}, typed ${typed}`).toBe(
              new Date(typed).toISOString(),
            )
            expect(body.expiresAt).not.toBe(stored)
          } finally {
            unmount()
            vi.unstubAllGlobals()
          }
        },
      ),
      { numRuns: 6, endOnFailure: true },
    )
  }, 60_000)
})

describe('an expiry the page cannot read is refused in the dialog', () => {
  // Kills: `toISOString` throwing on a five-digit year, so Save does nothing and says nothing.
  it('AC-7: an expiry of 12026-01-01T10:00 shows the expiry sentence and sends nothing; correcting the year then saves it', async () => {
    const api = fakeApi([TEN])
    const user = userEvent.setup()
    renderPage()
    await rowOf(TEN.id)
    await openNew(user, api)
    await fillForm(user, {
      code: 'FARYEAR',
      kind: 'Percent',
      value: '10',
      expires: '12026-01-01T10:00',
    })
    expect(field('expires').value, 'jsdom keeps the five-digit year').toBe('12026-01-01T10:00')
    await user.click(field('save'))

    await waitFor(() =>
      expect(text(screen.queryByTestId('admin-promotion-error'))).toBe(EXPIRY_REFUSAL),
    )
    await aTurn()
    expect(api.writes(), 'writes after the refusal').toEqual([])

    const corrected = '2026-01-01T10:00'
    setExpires(corrected)
    await user.click(field('save'))
    await waitFor(() => expect(api.of('POST')).toHaveLength(1))
    expect((api.of('POST')[0]!.body as { expiresAt: unknown }).expiresAt).toBe(
      new Date(corrected).toISOString(),
    )
    await waitFor(() =>
      expect(text(screen.getByTestId('admin-promotions-result'))).toBe('Created FARYEAR'),
    )
  })
})

/** One person's edits to a promotion, each the value it ends on; a field left out was not touched. */
interface Edits {
  code?: string
  discount?: { kind: 'percent'; percentBps: number } | { kind: 'fixed'; amountOffMinor: number }
  minimum?: number | null
  expiresAt?: string | null
  cap?: number | null
  active?: boolean
}

/** The row `p` once `e` is made to it in a GBP store. */
function edited(p: AdminPromotion, e: Edits): AdminPromotion {
  const row = { ...p }
  if (e.code !== undefined) row.code = e.code
  if (e.discount?.kind === 'percent') {
    Object.assign(row, { ...e.discount, amountOffMinor: null })
  }
  if (e.discount?.kind === 'fixed') {
    Object.assign(row, { ...e.discount, percentBps: null, currency: 'GBP' })
  }
  if (e.minimum !== undefined) row.minimumSubtotalMinor = e.minimum
  if (typeof e.minimum === 'number') row.currency = 'GBP'
  if (e.expiresAt !== undefined) row.expiresAt = e.expiresAt
  if (e.cap !== undefined) row.usageCap = e.cap
  if (e.active !== undefined) row.active = e.active
  return row
}

/** The edits that end on another value than the row the dialog opened on. */
function changedFrom(opened: AdminPromotion, e: Edits): Edits {
  const changed = { ...e }
  if (e.code === opened.code) delete changed.code
  const d = e.discount
  if (
    d?.kind === opened.kind &&
    (d.kind === 'percent'
      ? d.percentBps === opened.percentBps
      : d.amountOffMinor === opened.amountOffMinor)
  ) {
    delete changed.discount
  }
  if (e.minimum === opened.minimumSubtotalMinor) delete changed.minimum
  if (e.expiresAt === opened.expiresAt) delete changed.expiresAt
  if (e.cap === opened.usageCap) delete changed.cap
  if (e.active === opened.active) delete changed.active
  return changed
}

/** The PATCH body that names exactly `e`: a discount whole, and an amount with the store's currency. */
const bodyOf = (e: Edits): Record<string, unknown> => ({
  ...(e.code !== undefined && { code: e.code }),
  ...e.discount,
  ...(e.discount?.kind === 'fixed' && { currency: 'GBP' }),
  ...(e.minimum !== undefined && { minimumSubtotalMinor: e.minimum }),
  ...(typeof e.minimum === 'number' && { currency: 'GBP' }),
  ...(e.expiresAt !== undefined && { expiresAt: e.expiresAt }),
  ...(e.cap !== undefined && { usageCap: e.cap }),
  ...(e.active !== undefined && { active: e.active }),
})

/** Makes `e` in the open dialog. */
async function makeEdits(user: ReturnType<typeof userEvent.setup>, e: Edits) {
  if (e.code !== undefined) put('code', e.code)
  if (e.discount?.kind === 'percent') {
    await chooseKind(user, 'Percent')
    put('value', toPercentInput(e.discount.percentBps))
  }
  if (e.discount?.kind === 'fixed') {
    await chooseKind(user, 'Fixed amount')
    put('value', toMoneyInput(e.discount.amountOffMinor, 'GBP'))
  }
  if (e.minimum !== undefined) {
    put('minimum', e.minimum === null ? '' : toMoneyInput(e.minimum, 'GBP'))
  }
  if (e.expiresAt !== undefined) setExpires(e.expiresAt === null ? '' : localInput(e.expiresAt))
  if (e.cap !== undefined) put('cap', e.cap === null ? '' : String(e.cap))
  if (e.active !== undefined && field('active').checked !== e.active) {
    await user.click(field('active'))
  }
}

const EXPIRY = '2099-03-10T20:10:00.000Z'
// What the edited code holds when the dialog opens: a percent and a fixed one with everything set, and a bare percent.
const FULL_PERCENT = {
  percentBps: 1250,
  currency: 'GBP',
  minimumSubtotalMinor: 2000,
  expiresAt: EXPIRY,
  usageCap: 5,
}
const FULL_FIXED = {
  ...FULL_PERCENT,
  kind: 'fixed' as const,
  percentBps: null,
  amountOffMinor: 750,
}
const BARE = { percentBps: 1250 }
const mine = (over: Partial<AdminPromotion>) =>
  promotion({ id: 'promo-mine', code: 'MINE10', usedCount: 2, ...over })

describe('a save writes what this merchant changed and nothing else', () => {
  // Kills: a dialog that sends every field it holds, so a code someone else switched off goes back on sale.
  it('AC-1: a code switched off and its cap changed elsewhere, then only its expiry edited here: the PATCH is { expiresAt } alone, the code stays off with the new cap, and its row reads Inactive', async () => {
    const opened = mine(FULL_PERCENT)
    const api = fakeApi([opened])
    const user = userEvent.setup()
    renderPage()
    await rowOf(opened.id)
    api.elsewhere(opened.id, { active: false, usageCap: 8 })
    expect(text(stateOf(opened.id)), 'the row before the page hears of it').toBe('Active')

    await openEdit(user, opened.id)
    const typed = '2099-04-01T09:30'
    setExpires(typed)
    await user.click(field('save'))
    await dialogGone()

    const expiresAt = new Date(typed).toISOString()
    expect(api.writes().map((w) => [w.method, w.path, w.body])).toEqual([
      ['PATCH', `/api/admin/promotions/${opened.id}`, { expiresAt }],
    ])
    expect(api.stored(opened.id)).toEqual({ ...opened, active: false, usageCap: 8, expiresAt })
    await waitFor(() => expect(text(stateOf(opened.id))).toBe('Inactive'))
    expect(cellsOf(screen.getByTestId(`admin-promotions-row-${opened.id}`))).toContain('2 of 8')
  })

  // Kills: any one field still sent from the copy the dialog opened on, an edit missed, or a clear taken for no edit.
  it('AC-2: property: whatever is edited here and whatever changed elsewhere, one Save leaves the elsewhere state with these edits over it, and its body names only these edits', async () => {
    const orOpened = <T, U>(opened: T, other: fc.Arbitrary<U>) =>
      fc.oneof(fc.constant(opened), other)
    const minute = 60_000
    const edits: fc.Arbitrary<Edits> = fc.record(
      {
        code: fc.constantFrom('MINE10', 'RENAMED', 'other_code-2'),
        discount: fc.oneof(
          fc.record({
            kind: fc.constant('percent' as const),
            percentBps: orOpened(1250, fc.integer({ min: 1, max: 9999 })),
          }),
          fc.record({
            kind: fc.constant('fixed' as const),
            amountOffMinor: orOpened(750, fc.integer({ min: 1, max: 100_000 })),
          }),
        ),
        minimum: fc.oneof(fc.constant(null), orOpened(2000, fc.integer({ min: 0, max: 100_000 }))),
        expiresAt: fc.oneof(
          fc.constant(null),
          orOpened(
            EXPIRY,
            fc
              .integer({
                min: Date.parse('2027-01-01T00:00:00.000Z') / minute,
                max: Date.parse('2099-01-01T00:00:00.000Z') / minute,
              })
              .map((at) => new Date(at * minute).toISOString()),
          ),
        ),
        cap: fc.oneof(fc.constant(null), orOpened(5, fc.integer({ min: 1, max: 10_000 }))),
        active: fc.boolean(),
      },
      { requiredKeys: [] },
    )
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<Partial<AdminPromotion>>(FULL_PERCENT, FULL_FIXED, BARE),
        fc.boolean(),
        edits,
        edits,
        async (held, active, here, there) => {
          const opened = mine({ ...held, active })
          const theirs = edited(opened, there)
          const api = fakeApi([opened])
          const user = userEvent.setup()
          const { unmount } = renderPage()
          try {
            await rowOf(opened.id)
            api.elsewhere(opened.id, theirs)
            await openEdit(user, opened.id)
            await makeEdits(user, here)
            await user.click(field('save'))
            await dialogGone()

            const changed = changedFrom(opened, here)
            const body = bodyOf(changed)
            expect(api.writes().map((w) => [w.method, w.body])).toEqual(
              Object.keys(body).length === 0 ? [] : [['PATCH', body]],
            )
            expect(api.stored(opened.id)).toEqual(edited(theirs, changed))
          } finally {
            unmount()
            vi.unstubAllGlobals()
          }
        },
      ),
      // Each run renders the page; a failing one is reported as found, not shrunk through more renders.
      {
        numRuns: 14,
        endOnFailure: true,
        examples: [
          [
            FULL_PERCENT,
            true,
            {
              code: 'RENAMED',
              discount: { kind: 'fixed', amountOffMinor: 300 },
              minimum: 4500,
              expiresAt: '2030-01-02T03:04:00.000Z',
              cap: 9,
              active: false,
            },
            { cap: 77, minimum: null },
          ],
          [
            FULL_FIXED,
            true,
            { minimum: null, expiresAt: null, cap: null },
            { active: false, code: 'THEIRS', discount: { kind: 'percent', percentBps: 500 } },
          ],
        ],
      },
    )
  }, 60_000)

  // Kills: a value sent without its kind, which the server drops with a 200 when the kind changed meanwhile; or an
  // amount sent without the currency it needs.
  it.each<[string, { there: Edits; here: Edits; body: Record<string, unknown> }]>([
    [
      'a 10% code made £5 off elsewhere, then 15 typed here, is sent as a percent of 1500 and is stored as 15%',
      {
        there: { discount: { kind: 'fixed', amountOffMinor: 500 } },
        here: { discount: { kind: 'percent', percentBps: 1500 } },
        body: { kind: 'percent', percentBps: 1500 },
      },
    ],
    [
      'a 10% code made 20% elsewhere, then Fixed amount 5.00 chosen here, is sent as 500 GBP and is stored as £5 off',
      {
        there: { discount: { kind: 'percent', percentBps: 2000 } },
        here: { discount: { kind: 'fixed', amountOffMinor: 500 } },
        body: { kind: 'fixed', amountOffMinor: 500, currency: 'GBP' },
      },
    ],
  ])('AC-3: %s', async (_what, { there, here, body }) => {
    const theirs = edited(TEN, there)
    const api = fakeApi([TEN])
    const user = userEvent.setup()
    renderPage()
    await rowOf(TEN.id)
    api.elsewhere(TEN.id, theirs)

    await openEdit(user, TEN.id)
    if (here.discount?.kind === 'fixed') await makeEdits(user, here)
    else await typeInto(user, 'value', '15')
    await user.click(field('save'))
    await dialogGone()

    expect(api.writes().map((w) => w.body)).toEqual([body])
    expect(api.stored(TEN.id)).toEqual(edited(theirs, here))
  })

  // Kills: a minimum sent without its currency, which the server refuses; or a cleared one that also clears the
  // currency a code made a fixed amount elsewhere needs.
  it('AC-3: a minimum typed on a percent code goes with the store’s currency; cleared, it goes as null alone, and the code made £5 off elsewhere meanwhile keeps its amount and currency', async () => {
    const api = fakeApi([TEN])
    const user = userEvent.setup()
    renderPage()
    await openEdit(user, TEN.id)
    await typeInto(user, 'minimum', '20')
    await user.click(field('save'))
    await dialogGone()
    expect(api.writes().map((w) => w.body)).toEqual([
      { minimumSubtotalMinor: 2000, currency: 'GBP' },
    ])
    await waitFor(() => expect(editOf(TEN.id)).toBeEnabled())

    const theirs = edited(api.stored(TEN.id)!, { discount: { kind: 'fixed', amountOffMinor: 500 } })
    api.elsewhere(TEN.id, theirs)
    await openEdit(user, TEN.id)
    await typeInto(user, 'minimum', '')
    await user.click(field('save'))
    await dialogGone()

    expect(api.writes().map((w) => w.body)[1]).toEqual({ minimumSubtotalMinor: null })
    expect(api.stored(TEN.id)).toEqual({ ...theirs, minimumSubtotalMinor: null })
  })
})

describe('a Save with nothing changed writes nothing', () => {
  const other: Edits = {
    code: 'TYPEDOVER',
    discount: { kind: 'fixed', amountOffMinor: 900 },
    minimum: 100,
    expiresAt: '2031-01-01T00:00:00.000Z',
    cap: 99,
    active: false,
  }
  const asOpened: Edits = {
    code: 'MINE10',
    discount: { kind: 'percent', percentBps: 1250 },
    minimum: 2000,
    expiresAt: EXPIRY,
    cap: 5,
    active: true,
  }

  // Kills: an unchanged Save that writes the old copy, says "Saved" for nothing saved, or leaves the row reading Active
  // for a code switched off elsewhere.
  it.each<{ what: string; act: (user: ReturnType<typeof userEvent.setup>) => Promise<void> }>([
    { what: 'nothing touched', act: async () => {} },
    {
      what: 'every field typed over and put back',
      act: async (user) => {
        await makeEdits(user, other)
        await makeEdits(user, asOpened)
      },
    },
    {
      what: 'the same values written another way',
      act: async () => {
        put('code', ' MINE10 ')
        put('value', '12.50')
        put('minimum', '20')
        put('cap', '05')
      },
    },
  ])(
    'AC-4: with $what, Save sends no write, closes the dialog, says no "Saved" and reads the list again: a code switched off elsewhere reads Inactive',
    async ({ act: touch }) => {
      const opened = mine(FULL_PERCENT)
      const api = fakeApi([opened])
      const user = userEvent.setup()
      renderPage()
      await rowOf(opened.id)
      api.elsewhere(opened.id, { active: false })
      const reads = api.listGets().length

      await openEdit(user, opened.id)
      await touch(user)
      await user.click(field('save'))
      await dialogGone()

      expect(api.writes().map((w) => w.body)).toEqual([])
      await waitFor(() => expect(text(stateOf(opened.id))).toBe('Inactive'))
      expect(api.listGets().length, 'list reads').toBeGreaterThan(reads)
      expect(resultText(), 'the outcome line').toBe('')
      expect(api.stored(opened.id)).toEqual({ ...opened, active: false })
    },
  )

  // Kills: a half-typed expiry, whose text reads '' as one never set does, taken for no change and lost without a word.
  it('AC-4: on a code with no expiry, a half-typed expiry alone is refused in the dialog and nothing is sent; once it is emptied, Save closes the dialog and still sends nothing', async () => {
    const opened = mine(BARE)
    const api = fakeApi([opened])
    const user = userEvent.setup()
    renderPage()
    await openEdit(user, opened.id)
    // The browser reports a date with no time as bad input and gives the value ''; jsdom has no such state.
    const halfTyped = (badInput: boolean) =>
      Object.defineProperty(field('expires'), 'validity', {
        configurable: true,
        value: { badInput },
      })
    halfTyped(true)
    await user.click(field('save'))

    await waitFor(() =>
      expect(text(screen.queryByTestId('admin-promotion-error'))).toBe(EXPIRY_REFUSAL),
    )
    await aTurn()
    expect(screen.queryByTestId('admin-promotion-dialog'), 'the dialog').not.toBeNull()
    expect(api.writes().map((w) => w.body)).toEqual([])

    halfTyped(false)
    await user.click(field('save'))
    await dialogGone()
    expect(api.writes().map((w) => w.body)).toEqual([])
    expect(resultText(), 'the outcome line').toBe('')
  })
})

describe('the dialog takes no typing while its save is open', () => {
  const FIELDS = ['code', 'kind', 'value', 'minimum', 'expires', 'cap', 'active']
  const disabled = () => FIELDS.filter((name) => field(name).matches(':disabled'))
  const formNow = () =>
    FIELDS.map((name) => (name === 'active' ? field(name).checked : field(name).value))

  // Kills: words accepted after Save and lost when the answer closes the dialog; or fields still closed after a refusal,
  // or emptied by it.
  it.each([
    { dialog: 'New', id: null, done: 'Created TYPED5' },
    { dialog: 'Edit', id: 'promo-mine', done: 'Saved TYPED5' },
  ])(
    'AC-5: with the save of $dialog held, every field is disabled; a refusal enables them with what was typed, and an answer closes the dialog',
    async ({ id, done }) => {
      const message = 'The code TYPED5 is taken'
      const api = fakeApi([mine(FULL_PERCENT)], {
        hold: () => true,
        answers: [{ kind: 'refused', status: 409, code: 'promotion.code_taken', message }],
      })
      const user = userEvent.setup()
      renderPage()
      if (id === null) await openNew(user, api)
      else await openEdit(user, id)
      await makeEdits(user, {
        code: 'TYPED5',
        discount: { kind: 'fixed', amountOffMinor: 500 },
        minimum: 3000,
        expiresAt: '2031-01-01T00:00:00.000Z',
        cap: 12,
        active: false,
      })
      const typed = formNow()
      expect(disabled(), 'disabled before Save').toEqual([])

      await user.click(field('save'))
      await waitFor(() => expect(api.writes()).toHaveLength(1))
      await waitFor(() => expect(field('save')).toBeDisabled())
      expect(disabled(), 'disabled while the save is open').toEqual(FIELDS)

      await act(async () => {
        api.release()
      })
      await waitFor(() => expect(text(screen.queryByTestId('admin-promotion-error'))).toBe(message))
      await waitFor(() => expect(disabled(), 'disabled after the refusal').toEqual([]))
      expect(formNow()).toEqual(typed)

      await user.click(field('save'))
      await dialogGone()
      expect(resultText()).toBe(done)
      expect(api.writes()).toHaveLength(2)
    },
  )
})
