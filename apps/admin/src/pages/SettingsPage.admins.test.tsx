import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderWithProviders } from '@/tests/render'
import { SettingsPage } from './SettingsPage'

// The Admins section of Settings: who the store's admins are, adding one by email and removing one after one question.
// The fake API holds the list, so what a write changed shows only once the page reads it again.

interface ListedAdmin {
  id: string
  email: string
  you: boolean
}

const OWNER: ListedAdmin = { id: 'adm-1', email: 'owner@shop.example', you: true }
const COLLEAGUE: ListedAdmin = { id: 'adm-2', email: 'colleague@shop.example', you: false }

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
type Refusal = { status: number; code: string; message: string }

interface Reads {
  /** Every read of the list is refused so. */
  refusal?: Refusal
  /** Every read after the first waits for `releaseReads`. */
  hold?: boolean
}

/** Each write is recorded as it is sent and answered at `release`: refused as the test says, else applied. */
function fakeApi(refusals: Refusal[] = [], reads: Reads = {}) {
  const admins = [OWNER, COLLEAGUE]
  const writes: string[] = []
  const waiting: Array<() => void> = []
  const waitingReads: Array<() => void> = []
  let readsSent = 0
  vi.stubGlobal('fetch', async (input: string | URL | Request, init: RequestInit = {}) => {
    const { pathname } = new URL(
      String(input instanceof Request ? input.url : input),
      'http://localhost/',
    )
    const method = (init.method ?? 'GET').toUpperCase()
    if (pathname === '/api/csrf') return json({ data: { token: 'tok' } })
    if (pathname === '/api/admin/settings') return json({ data: { slots: [] } })
    if (method === 'GET' && pathname === '/api/admin/admins') {
      if (reads.refusal !== undefined) {
        const { status, code, message } = reads.refusal
        return json({ error: { code, message } }, status)
      }
      readsSent += 1
      if (reads.hold === true && readsSent > 1) {
        await new Promise<void>((resolve) => waitingReads.push(resolve))
      }
      return json({ data: { admins: [...admins] } })
    }
    if (!pathname.startsWith('/api/admin/admins')) {
      return json({ error: { code: 'not_mocked', message: pathname } }, 404)
    }
    const email = method === 'POST' ? (JSON.parse(String(init.body)) as ListedAdmin).email : ''
    const id = decodeURIComponent(pathname.split('/')[4] ?? '')
    writes.push(`${method} ${email || id}`)
    await new Promise<void>((resolve) => waiting.push(resolve))
    const refusal = refusals.shift()
    if (refusal !== undefined) {
      const { status, code, message } = refusal
      return json({ error: { code, message } }, status)
    }
    if (method === 'POST') {
      const added = { id: `adm-${admins.length + 1}`, email, you: false }
      admins.push(added)
      return json({ data: added }, 201)
    }
    admins.splice(
      admins.findIndex((a) => a.id === id),
      1,
    )
    return json({ data: { id } })
  })
  return {
    writes,
    /** Answers every write sent so far, once there is one. */
    async release() {
      await waitFor(() => expect(waiting.length).toBeGreaterThan(0))
      await act(async () => {
        for (const answer of waiting.splice(0)) answer()
      })
    },
    /** Answers every held read of the list, once there is one. */
    async releaseReads() {
      await waitFor(() => expect(waitingReads.length).toBeGreaterThan(0))
      await act(async () => {
        for (const answer of waitingReads.splice(0)) answer()
      })
    },
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

/** `k` clicks before the page can render again. */
function clicks(button: HTMLElement, k: number): void {
  act(() => {
    for (let i = 0; i < k; i += 1) button.click()
  })
}

async function add(email: string, k = 1): Promise<void> {
  fireEvent.change(await screen.findByTestId('admins-add-email'), { target: { value: email } })
  const submit = screen.getByTestId<HTMLButtonElement>('admins-add-submit')
  await waitFor(() => expect(submit.disabled).toBe(false))
  clicks(submit, k)
}

/** Presses Remove on the admin's row, then answers the question it asks with `k` clicks on its own Remove. */
async function remove(id: string, k = 1): Promise<void> {
  clicks(await screen.findByTestId(`admins-remove-${id}`), 1)
  const question = await screen.findByRole('dialog')
  clicks(within(question).getByRole('button', { name: /^remove/i }), k)
}

const message = () => screen.queryByTestId('admins-message')?.textContent ?? ''
const listed = () =>
  screen.queryAllByTestId(/^admins-row-/).map((row) => row.getAttribute('data-testid'))

describe('AC-7: the Admins section of Settings', () => {
  // Defect: a merchant can press Remove on themselves, or cannot tell which row is theirs.
  it('AC-7: it lists each admin, says "you" on the caller’s row and offers Remove on every row but that one', async () => {
    fakeApi()
    renderWithProviders(<SettingsPage />)
    await screen.findByTestId(`admins-row-${OWNER.id}`)

    const rows = [OWNER, COLLEAGUE].map(({ id, email }) => {
      const row = screen.getByTestId(`admins-row-${id}`)
      return {
        id,
        named: row.textContent!.includes(email),
        you: /\byou\b/i.test(row.textContent!.replace(email, ' ')),
        removable: within(row).queryByTestId(`admins-remove-${id}`) !== null,
      }
    })

    expect(rows).toEqual([
      { id: OWNER.id, named: true, you: true, removable: false },
      { id: COLLEAGUE.id, named: true, you: false, removable: true },
    ])
    expect(listed()).toHaveLength(rows.length)
  })

  // Defect: a refusal is swallowed or reworded, or leaves the button dead; a success does not say what comes next.
  it('AC-7: a refused Add or Remove shows the store’s own words and can be tried again; an Add that worked says what was mailed, how long the link lasts and where to sign in, and lists the new admin', async () => {
    const refusals: Refusal[] = [
      { status: 400, code: 'validation.failed', message: 'Enter a full email address' },
      { status: 409, code: 'admins.already_admin', message: 'They are already an admin' },
      { status: 409, code: 'admins.store_url_unset', message: 'Set store.url first' },
      { status: 409, code: 'admins.mail_not_set_up', message: 'Run nymbal admin add instead' },
    ]
    const gone = { status: 404, code: 'admins.not_found', message: 'They are not an admin' }
    const api = fakeApi([...refusals, gone])
    renderWithProviders(<SettingsPage />)
    const email = 'new@shop.example'

    for (const refusal of refusals) {
      await add(email)
      await api.release()
      await waitFor(() => expect(message()).toBe(refusal.message))
    }
    await remove(COLLEAGUE.id)
    await api.release()
    await waitFor(() => expect(message()).toBe(gone.message))
    await add(email)
    await api.release()

    const said = `Added. We mailed ${email} a link to set a password; it works for 15 minutes, then they can use Forgot password on the shop. They sign in here: ${window.location.origin}`
    await waitFor(() => expect(message().slice(0, said.length)).toBe(said))
    expect(await screen.findByTestId('admins-row-adm-3')).toHaveTextContent(email)
    expect(api.writes).toEqual([
      ...refusals.map(() => `POST ${email}`),
      `DELETE ${COLLEAGUE.id}`,
      `POST ${email}`,
    ])
  })

  // Defect: a list the store would not give reads as a store with no admins.
  it('a list the store refuses shows its words in place of the list, and no admin rows', async () => {
    const refusal = {
      status: 500,
      code: 'internal',
      message: 'The store could not read its admins',
    }
    fakeApi([], { refusal })
    renderWithProviders(<SettingsPage />)

    expect(await screen.findByTestId('admins-error')).toHaveTextContent(refusal.message)
    expect(screen.queryByRole('list', { name: 'Admins' })).toBeNull()
    expect(listed()).toEqual([])
  })

  // Defect: an Add clears the field only once the list has been read again, erasing what was typed meanwhile.
  it('an address typed while the list is read again after an Add is kept when the list arrives', async () => {
    const api = fakeApi([], { hold: true })
    renderWithProviders(<SettingsPage />)
    await add('first@shop.example')
    await api.release()
    const field = screen.getByTestId<HTMLInputElement>('admins-add-email')
    await waitFor(() => expect(message()).toMatch(/^Added\./))

    fireEvent.change(field, { target: { value: 'second@shop.example' } })
    await api.releaseReads()

    expect(await screen.findByTestId('admins-row-adm-3')).toHaveTextContent('first@shop.example')
    expect(field.value).toBe('second@shop.example')
  })

  // Defect: the question closes and leaves the focus nowhere, so a keyboard user starts again at the top of the page.
  it('AC-7: by keyboard, Escape on Remove’s question gives its button the focus back, and a confirmed Remove gives it to the Add field', async () => {
    const api = fakeApi()
    renderWithProviders(<SettingsPage />)
    const button = await screen.findByTestId(`admins-remove-${COLLEAGUE.id}`)
    const closed = () => waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    button.focus()
    await userEvent.keyboard('{Enter}')
    await screen.findByRole('dialog')
    await userEvent.keyboard('{Escape}')
    await closed()
    await waitFor(() => expect(document.activeElement).toBe(button))

    await userEvent.keyboard('{Enter}')
    within(await screen.findByRole('dialog'))
      .getByRole('button', { name: /^remove/i })
      .focus()
    await userEvent.keyboard('{Enter}')
    await closed()
    await api.release()
    await waitFor(() => expect(listed()).toEqual([`admins-row-${OWNER.id}`]))
    expect(document.activeElement).toBe(screen.getByTestId('admins-add-email'))
  })

  // Defect: the handler takes a second click while the first request is in flight, or Remove acts without asking.
  it('AC-7: property: k rapid clicks on Add send one request, and k on Remove’s confirmation send one, for the admin named', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 6 }), async (k) => {
        const api = fakeApi()
        try {
          renderWithProviders(<SettingsPage />)
          await add('new@shop.example', k)
          await api.release()
          await screen.findByTestId('admins-row-adm-3')
          expect(api.writes).toEqual(['POST new@shop.example'])

          clicks(screen.getByTestId(`admins-remove-${COLLEAGUE.id}`), 1)
          const question = await screen.findByRole('dialog')
          expect(api.writes.length, 'Remove asks first').toBe(1)
          clicks(within(question).getByRole('button', { name: /^remove/i }), k)
          await api.release()

          await waitFor(() =>
            expect(listed()).toEqual([`admins-row-${OWNER.id}`, 'admins-row-adm-3']),
          )
          expect(api.writes.slice(1)).toEqual([`DELETE ${COLLEAGUE.id}`])
        } finally {
          cleanup()
          vi.unstubAllGlobals()
        }
      }),
      { numRuns: 4 },
    )
  }, 60_000)
})
