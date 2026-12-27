import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useNotifications } from '@/hooks/useNotifications'
import { usePendingProposalCount } from '@/hooks/useProposals'
import { createEventHandlers } from '@/realtime/handlers'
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
import { InboxPage } from './InboxPage'

// The Inbox's Import copy tab over a fake admin API: approving all of an import's copy sends what the dialog counted
// and no more, reads nothing while it runs, and stops with the page. The dialog, the run and the live event handler are
// the real ones.

beforeEach(() => {
  useNotifications.getState().clearAll()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

const rowsOf = (n: number) => Array.from({ length: n }, (_, i) => copyRow(i + 1))

/** The sidebar's count, which stays on screen beside the Inbox. */
function PendingCount() {
  const { data } = usePendingProposalCount()
  return <output data-testid="count">{data ?? 'none read'}</output>
}

describe('AC-13: Approve all confirms and sends what waited when it opened', () => {
  it('AC-13: property: whatever the number of rows waiting, the dialog names their number and Confirm sends each of them once and no other; rows that arrive after it opened stay in the tab', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 60 }),
        fc.integer({ min: 0, max: 3 }),
        async (n, arriving) => {
          const rows = rowsOf(n)
          const api = fakeInboxApi(rows)
          const { unmount } = renderWithProviders(<InboxPage />)
          try {
            await openImportTab()
            await settle()
            const said = await openApproveAll()
            const late = Array.from({ length: arriving }, (_, i) => copyRow(1000 + i))
            api.waiting = [...late, ...api.waiting]
            confirmBulk()
            const result = await bulkResult()

            expect(said).toMatch(new RegExp(`(?<!\\d)${n}(?!\\d)`))
            expect([...api.posts].sort()).toEqual(rows.map((r) => r.id).sort())
            expect(result).toMatch(new RegExp(`Approved ${n}(?!\\d)`))
            expect(api.waiting.map((r) => r.id)).toEqual(late.map((r) => r.id))
          } finally {
            unmount()
            vi.unstubAllGlobals()
          }
        },
      ),
      {
        numRuns: 5,
        // Around a page of the tab (50), a page of the read (200) and more than two of them: a row costs 30 ms.
        examples: [
          [1, 1],
          [51, 0],
          [200, 2],
          [401, 1],
        ],
        endOnFailure: true,
      },
    )
  }, 300_000)

  it('AC-13: with none waiting there is nothing to approve: the button is not there or is off, and a click sends nothing', async () => {
    const api = fakeInboxApi([])
    renderWithProviders(<InboxPage />)
    await openImportTab()
    await settle()

    const offered = screen
      .queryAllByTestId<HTMLButtonElement>('admin-inbox-bulk-approve')
      .filter((button) => !button.disabled)
    offered.forEach((button) => button.click())
    await settle()

    expect(offered.length).toBe(api.waiting.length)
    expect(api.posts).toEqual([])
  })
})

describe('AC-14: a run reads nothing until it ends, and stops with the page', () => {
  it('AC-14: leaving the page while the store makes the run wait ends the run at once, sending nothing more, and coming back shows the cards and Approve all again', async () => {
    const api = fakeInboxApi(rowsOf(4), { limited: (nth) => (nth === 2 ? '60' : undefined) })
    const { rerender } = renderWithProviders(<InboxPage />)
    await openImportTab()
    await openApproveAll()
    confirmBulk()
    await screen.findAllByText(/Waiting 60 s/, undefined, { timeout: 5000 })

    rerender(<></>)
    await settle()
    rerender(<InboxPage />)
    await openImportTab()
    await screen.findByTestId('admin-inbox-bulk-approve', undefined, { timeout: 5000 })
    await waitFor(() =>
      expect(screen.getByTestId<HTMLButtonElement>('admin-inbox-bulk-approve').disabled).toBe(
        false,
      ),
    )
    await settle()

    expect(api.posts).toEqual(['copy-1', 'copy-2'])
    expect(screen.queryByText(/The cards come back when the run ends/)).toBeNull()
    expect(screen.getByTestId('admin-inbox-tab-import').textContent).toMatch(/\(3\)/)
  }, 30_000)

  it('AC-14: while the store makes the run wait, the dialog says how long and Stop ends the run at once with the rest not confirmed', async () => {
    const api = fakeInboxApi(rowsOf(4), { limited: (nth) => (nth === 3 ? '90' : undefined) })
    renderWithProviders(<InboxPage />)
    await openImportTab()
    await openApproveAll()
    confirmBulk()
    await screen.findAllByText(/Waiting 90 s: the store is limiting requests/, undefined, {
      timeout: 5000,
    })

    fireEvent.click(screen.getByTestId('admin-inbox-bulk-stop'))
    const result = await bulkResult(5000)
    await settle()

    expect(api.posts).toEqual(['copy-1', 'copy-2', 'copy-3'])
    expect(result).toMatch(/Approved 2\. 2 not confirmed: the run stopped/)
  }, 30_000)

  it('AC-14: with two live events per approval, no proposal, list or count is read between Confirm and the last approval; once it ends the list and the count are each read once', async () => {
    const rows = rowsOf(6)
    let live: ReturnType<typeof createEventHandlers> | undefined
    let readsBefore = 0
    const readsDuring: string[] = []
    const api = fakeInboxApi(rows, {
      changed: new Set(['copy-2']),
      onDecided: (row) => {
        readsDuring.push(...api.reads.slice(readsBefore))
        readsBefore = api.reads.length
        const about = {
          proposalId: row.id,
          tool: row.tool,
          command: row.command,
          proposerId: 'role:import',
          agentName: 'nymbal-import',
        }
        act(() => {
          live!('proposal.approved.v1', { ...about, decidedBy: { kind: 'admin', id: 'admin-1' } })
          live!('proposal.applied.v1', { ...about, outcome: { status: 200 } })
        })
      },
      // A turn between the approvals, in which a refetch the events caused would be sent.
      hold: () => new Promise((resolve) => setTimeout(resolve, 5)),
    })
    const { queryClient } = renderWithProviders(
      <>
        <PendingCount />
        <InboxPage />
      </>,
    )
    live = createEventHandlers(queryClient)
    await openImportTab()
    await openApproveAll()
    await settle()
    readsBefore = api.reads.length

    confirmBulk()
    const result = await bulkResult()
    await waitFor(() => expect(screen.getByTestId('count').textContent).toBe('1'))
    await settle()

    const after = api.reads.slice(readsBefore)
    const times = (of: (read: string) => boolean) => after.filter(of).length
    expect(readsDuring).toEqual([])
    expect(result).toMatch(/Approved 5(?!\d)/)
    expect(api.posts.length).toBe(rows.length)
    // Each address once: the count, the list, and the one card left.
    expect(after.length, after.join('\n')).toBe(new Set(after).size)
    expect(times((r) => r.startsWith('/api/admin/proposals?'))).toBeGreaterThanOrEqual(1)
    expect(times((r) => r.startsWith('/api/admin/import-copy?'))).toBeGreaterThanOrEqual(1)
  }, 60_000)

  it('AC-14: property: leaving the page while the k-th request is in flight sends nothing after it', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 4 }), async (k) => {
        let answer: () => void = () => undefined
        const api = fakeInboxApi(rowsOf(6), {
          hold: (nth) =>
            nth === k ? new Promise<void>((resolve) => (answer = resolve)) : undefined,
        })
        const { unmount } = renderWithProviders(<InboxPage />)
        await openImportTab()
        await openApproveAll()
        confirmBulk()
        await waitFor(() => expect(api.posts.length).toBe(k), { timeout: 5000 })

        unmount()
        answer()
        await settle()

        expect(api.posts.length).toBe(k)
        vi.unstubAllGlobals()
      }),
      { numRuns: 4, endOnFailure: true },
    )
  }, 60_000)
})
