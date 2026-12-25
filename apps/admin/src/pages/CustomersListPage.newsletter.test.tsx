import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderWithProviders } from '@/tests/render'
import { CustomersListPage } from './CustomersListPage'

// The newsletter list on the Customers page, against a fake admin API: the dialog, the file its download saves, and
// what an empty list and a failed read say.

const WORDS =
  'Nymbal collects these addresses but does not send newsletters. Download the list and import it into your mail service. The file is a copy: download a fresh one before each import, and remove anyone no longer in it.'
const NOBODY = /no (newsletter )?subscribers/i
/** As the admin's other pages say it. */
const UNREAD = /could not be loaded/i

interface Subscriber {
  email: string
  confirmedAt: string
}

/** More of them than any day of a month, so the count cannot be read off a date. */
const SUBSCRIBERS: Subscriber[] = Array.from({ length: 41 }, (_, i) => ({
  email: `reader+${i}@example.test`,
  confirmedAt: new Date(Date.UTC(2026, 10, 28) - i * 86_400_000).toISOString(),
}))

/** What `GET /api/admin/newsletter` answers now: these subscribers, or a 500 when null. */
let served: Subscriber[] | null = null

/** The admin API, answering the newsletter list with `subscribers` until `served` changes. */
function fakeApi(subscribers: Subscriber[] | null): void {
  served = subscribers
  vi.stubGlobal('fetch', async (input: string | URL | Request) => {
    const { pathname } = new URL(
      input instanceof Request ? input.url : String(input),
      'http://admin.test',
    )
    const answer = (data: unknown) => new Response(JSON.stringify({ data }), { status: 200 })
    if (pathname === '/api/admin/customers') return answer({ customers: [] })
    if (pathname === '/api/admin/newsletter' && served !== null)
      return answer({ subscribers: served })
    return new Response(
      JSON.stringify({ error: { code: 'internal', message: 'Internal server error' } }),
      { status: 500 },
    )
  })
}

/** The Customers page with the newsletter list opened, once it has been read. */
async function openedList(subscribers: Subscriber[] | null, says: RegExp): Promise<HTMLElement> {
  fakeApi(subscribers)
  renderWithProviders(<CustomersListPage />)
  await userEvent.click(screen.getByTestId('newsletter-open'))
  const dialog = await screen.findByTestId('newsletter-dialog')
  await waitFor(() => expect(dialog).toHaveTextContent(says))
  return dialog
}

/** The files the page saves from now on, by the name each is saved under. */
function savedFiles(): Array<{ name: string; blob: Blob }> {
  const blobs = new Map<string, Blob>()
  const saved: Array<{ name: string; blob: Blob }> = []
  vi.stubGlobal(
    'URL',
    class extends URL {
      static override createObjectURL(blob: Blob): string {
        const url = `blob:admin/${blobs.size}`
        blobs.set(url, blob)
        return url
      }
      static override revokeObjectURL(): void {}
    },
  )
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    saved.push({ name: this.download, blob: blobs.get(this.href)! })
  })
  return saved
}

function textOf(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error)
    reader.readAsText(blob)
  })
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('the newsletter list on the Customers page', () => {
  it('AC-6: the Newsletter button opens the list with its count and what to do with it, and the download reads the list again and holds the header and one line per address', async () => {
    const saved = savedFiles()
    const dialog = await openedList(SUBSCRIBERS, /(?<!\d)41(?!\d)/)

    expect(dialog).toHaveTextContent(WORDS)
    for (const { email } of SUBSCRIBERS) expect(dialog).toHaveTextContent(email)

    // While the dialog is open, three readers leave and one joins: the file is the list as it stands at the press.
    const now: Subscriber[] = [
      {
        email: 'newcomer@example.test',
        confirmedAt: new Date(Date.UTC(2026, 10, 29)).toISOString(),
      },
      ...SUBSCRIBERS.slice(3),
    ]
    served = now
    await userEvent.click(screen.getByTestId('newsletter-download'))
    await waitFor(() => expect(saved.map((f) => f.name)).toEqual(['newsletter-subscribers.csv']))
    const lines = (await textOf(saved[0]!.blob)).trimEnd().split(/\r?\n/)
    expect(lines).toEqual(['email,confirmed_at', ...now.map((r) => `${r.email},${r.confirmedAt}`)])

    // A press whose read fails says so and saves nothing, rather than a stale copy.
    served = null
    await userEvent.click(screen.getByTestId('newsletter-download'))
    await waitFor(() => expect(dialog).toHaveTextContent(UNREAD))
    expect(saved).toHaveLength(1)
  })

  it('AC-6: an empty list says there are no subscribers and offers no download', async () => {
    const dialog = await openedList([], NOBODY)
    expect(dialog).not.toHaveTextContent(UNREAD)
    expect(screen.queryByTestId('newsletter-download')).toBeNull()
  })

  it('AC-6: Escape closes the list and the Newsletter button has the focus again', async () => {
    const dialog = await openedList([], NOBODY)
    expect(dialog.contains(document.activeElement)).toBe(true)
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByTestId('newsletter-dialog')).toBeNull())
    expect(document.activeElement).toBe(screen.getByTestId('newsletter-open'))
  })

  it('AC-6: a failed read says the list could not be loaded, not that there are no subscribers, and offers no download', async () => {
    const dialog = await openedList(null, UNREAD)
    expect(dialog).not.toHaveTextContent(NOBODY)
    expect(screen.queryByTestId('newsletter-download')).toBeNull()
  })
})
