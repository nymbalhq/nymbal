import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ProposalView } from '@nymbalhq/types'
import { InboxPage } from '@/pages/InboxPage'
import {
  bulkResult,
  confirmBulk,
  copyRow,
  fakeInboxApi,
  openApproveAll,
  openImportTab,
  settle,
} from '@/tests/import-copy-inbox'
import { renderWithProviders } from '@/tests/render'

// Approve all, from the Inbox over a fake admin API, for a merchant on a keyboard or a screen reader: where focus is
// from the button that opens the dialog to the one it goes back to, and what a wait shows and says. The browser's own
// part (a focused button that is disabled loses focus) is not jsdom's, so these ask for the move itself.

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const rowsOf = (n: number) => Array.from({ length: n }, (_, i) => copyRow(i + 1))
const button = (id: string) => screen.getByTestId<HTMLButtonElement>(`admin-inbox-bulk-${id}`)
const focused = () => document.activeElement as HTMLElement
/** What has focus, by its test id or the text on it. */
const focusedName = () => focused().dataset['testid'] ?? focused().textContent
const escape = () => fireEvent.keyDown(focused(), { key: 'Escape' })
/** Presses a button as the keyboard does: focus is on it. */
function press(el: HTMLElement): void {
  act(() => el.focus())
  fireEvent.click(el)
}

/** Opens the dialog of Approve all or Reject all from the keyboard and waits until it can be confirmed. */
async function openByKeyboard(verb: 'approve' | 'reject'): Promise<void> {
  await openImportTab()
  await waitFor(() => expect(button(verb).disabled).toBe(false))
  press(button(verb))
  await screen.findByTestId('admin-inbox-bulk-confirm')
  await waitFor(() => expect(button('confirm').disabled).toBe(false))
}

describe('AC-14: focus through a run of Approve all', () => {
  // Kills: focus left on the disabled Confirm, which a browser drops to the page, so that Escape reaches nothing.
  it('AC-14: Confirm moves focus to Stop; Escape there stops the run after the request in flight and leaves the dialog open, with focus on Close', async () => {
    let answer: () => void = () => undefined
    const api = fakeInboxApi(rowsOf(3), {
      hold: () => new Promise<void>((resolve) => (answer = resolve)),
    })
    renderWithProviders(<InboxPage />)
    await openByKeyboard('approve')

    press(button('confirm'))
    await waitFor(() => expect(api.posts.length).toBe(1))
    await waitFor(() => expect(focusedName()).toBe('admin-inbox-bulk-stop'))
    escape()
    answer()
    const result = await bulkResult(5000)

    expect(result).toMatch(/Approved 1\. 2 not confirmed/)
    expect(api.posts).toEqual(['copy-1'])
    expect(within(screen.getByRole('dialog')).getByTestId('admin-inbox-bulk-result')).toBe(
      screen.getByTestId('admin-inbox-bulk-result'),
    )
    expect(focusedName()).toBe('Close')
  }, 20_000)

  // Kills: a close that leaves focus on the page, or on a button that is disabled because nothing waits any more.
  it('AC-14: property: whichever button opened the dialog and however it closes, before a run or after one, focus is on that button, or on the Import copy tab when the run left nothing waiting', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom('approve' as const, 'reject' as const),
        fc.constantFrom('before', 'after, some left', 'after, none left'),
        fc.constantFrom('its button', 'Escape'),
        async (verb, when, how) => {
          fakeInboxApi(rowsOf(2), {
            changed: new Set(when === 'after, some left' ? ['copy-2'] : []),
          })
          const { unmount } = renderWithProviders(<InboxPage />)
          try {
            await openByKeyboard(verb)
            if (when !== 'before') {
              press(button('confirm'))
              await bulkResult(5000)
              await settle()
            }
            const name = when === 'before' ? 'Cancel' : 'Close'
            if (how === 'Escape') escape()
            else {
              const footer = within(screen.getByRole('dialog'))
                .getAllByRole('button', { name })
                .find((el) => el.querySelector('svg') === null)!
              press(footer)
            }
            await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
            await settle()

            const opener = `admin-inbox-bulk-${verb}`
            expect(button(verb).disabled).toBe(when === 'after, none left')
            expect(focusedName()).toBe(
              when === 'after, none left' ? 'admin-inbox-tab-import' : opener,
            )
          } finally {
            unmount()
            vi.unstubAllGlobals()
          }
        },
      ),
      {
        numRuns: 12,
        endOnFailure: true,
        examples: [
          ['approve', 'after, none left', 'its button'],
          ['reject', 'before', 'Escape'],
          ['approve', 'after, some left', 'Escape'],
        ],
      },
    )
  }, 60_000)
})

describe('AC-16: a failed row says no id', () => {
  // Kills: the store's own message for a deleted product, `product not found: <id>`, printed after the name as it came.
  it('AC-16: copy whose product was deleted before or during the run fails under the product’s name, or as one no longer in the store, with no product or proposal id', async () => {
    const [open, gone] = rowsOf(2)
    const rows: ProposalView[] = [
      {
        ...open!,
        target: { state: 'found', kind: 'product', id: 'prod-1', label: 'Desk Lamp', facts: [] },
      },
      { ...gone!, target: { state: 'gone', kind: 'product', id: 'prod-2' } },
    ]
    fakeInboxApi(rows, {
      failed: new Map(rows.map((r, i) => [r.id, `product not found: prod-${i + 1}`])),
    })
    renderWithProviders(<InboxPage />)
    await openImportTab()
    await openApproveAll()
    confirmBulk()
    const result = await bulkResult(5000)

    const lines = within(screen.getByTestId('admin-inbox-bulk-result'))
      .getAllByRole('listitem')
      .map((el) => el.textContent)
    expect(lines).toEqual([
      expect.stringMatching(/^Desk Lamp\b/),
      expect.stringMatching(/^A product no longer in the store\b/),
    ])
    expect(result).not.toMatch(/prod-\d|copy-\d/)
  })
})

describe('AC-17: what the dialog says a run touches', () => {
  it('AC-17: only the rows waiting when it opened are touched, and no other proposal', async () => {
    fakeInboxApi(rowsOf(2))
    renderWithProviders(<InboxPage />)
    await openImportTab()

    expect(await openApproveAll()).toMatch(/are touched, and no other proposal\./)
  })
})

describe('AC-18: a wait counts down', () => {
  const second = () => act(() => vi.advanceTimersByTimeAsync(1000))

  // Kills: a label that stands at 20 s for 20 s; a count inside the live region, read out every second; a second wait
  // that goes on from where the first one ended; the live region's time shown beside the count, two times at once.
  it('AC-18: a 20 s wait shows 20, 19 and so on to 1, a second each, and a 5 s wait after it shows 5 to 1, as the one time on screen with its reason, while what a screen reader is told is each wait once, at its length', async () => {
    const api = fakeInboxApi(rowsOf(2), {
      limited: (nth) => (nth === 1 ? '20' : nth === 2 ? '5' : undefined),
    })
    renderWithProviders(<InboxPage />)
    await openImportTab()
    await openApproveAll()
    vi.useFakeTimers()
    confirmBulk()
    await act(() => vi.advanceTimersByTimeAsync(0))

    const shown: number[] = []
    const announced: string[] = []
    for (let s = 0; s < 25; s += 1) {
      const wait = button('wait')
      expect(wait.closest('[aria-live], [role="status"]')).toBeNull()
      // One time on screen, with its reason; the live region's sentence is for a screen reader only.
      const onScreen = within(screen.getByRole('dialog'))
        .getAllByText(/Waiting \d+ s/)
        .filter((el) => el.closest('.sr-only') === null)
      expect(onScreen).toEqual([wait])
      expect(wait.textContent).toMatch(/: the store is limiting requests\.$/)
      shown.push(Number(/(\d+) s\b/.exec(wait.textContent ?? '')?.[1]))
      announced.push(within(screen.getByRole('dialog')).getByRole('status').textContent ?? '')
      await second()
    }

    const from = (n: number) => Array.from({ length: n }, (_, i) => n - i)
    expect(shown).toEqual([...from(20), ...from(5)])
    expect([announced[0], announced[20]]).toEqual([
      expect.stringMatching(/\b20 s\b/),
      expect.stringMatching(/\b5 s\b/),
    ])
    expect(announced).toEqual(announced.map((_, s) => announced[s < 20 ? 0 : 20]))
    expect(api.posts).toEqual(['copy-1', 'copy-1', 'copy-1', 'copy-2'])
  }, 20_000)
})
