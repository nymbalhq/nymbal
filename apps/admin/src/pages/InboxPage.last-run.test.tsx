import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  bulkResult,
  confirmBulk,
  copyRow,
  fakeInboxApi,
  openApproveAll,
  openImportTab,
  settle,
  type InboxApi,
} from '@/tests/import-copy-inbox'
import { renderWithProviders } from '@/tests/render'
import { InboxPage } from './InboxPage'

// A run of Approve all whose result the merchant did not get to close: they were signed out in the middle, or went to
// another page. The Inbox tells them the next time they open it, once. The run, what it leaves behind and the page
// that reads it are the real ones, over a fake admin API.

const KEPT = 'nymbal.admin.import-copy.last-run'

beforeEach(() => {
  sessionStorage.clear()
})
afterEach(() => {
  sessionStorage.clear()
  vi.unstubAllGlobals()
})

/** What the store answers for a row. */
type Fate = 'done' | 'changed' | 'decided' | 'failed' | 'signed out'
interface Counts {
  done: number
  changed: number
  decided: number
  failed: number
  notSent: number
}

/** What became of the rows: a lost session ends the run at its row, leaving the page after the one in flight. */
function countsOf(fates: readonly Fate[], leftDuring: number | null): Counts {
  const counts: Counts = { done: 0, changed: 0, decided: 0, failed: 0, notSent: 0 }
  for (const [i, fate] of fates.entries()) {
    if (fate === 'signed out' || (leftDuring !== null && i >= leftDuring)) {
      counts.notSent = fates.length - i
      break
    }
    counts[fate] += 1
  }
  return counts
}

/** The parts of the dialog's sentence that say the counts. */
function partsOf(counts: Counts): string[] {
  const { done, changed, decided, failed, notSent } = counts
  return [
    `Approved ${done}.`,
    ...(changed > 0 ? [`${changed} left:`] : []),
    ...(decided > 0 ? [`${decided} already decided.`] : []),
    ...(failed > 0 ? [`${failed} failed.`] : []),
    ...(notSent > 0 ? [`${notSent} not confirmed:`] : []),
  ]
}

const lastRun = () => screen.queryByTestId('admin-inbox-last-run')
const kept = (): unknown => JSON.parse(sessionStorage.getItem(KEPT) ?? 'null')

/** Resolves once the run has sent its `nth` request. */
const sent = (api: InboxApi, nth: number) =>
  waitFor(() => expect(api.posts.length).toBe(nth), { timeout: 5000 })

/**
 * When the merchant goes: during the k-th request, coming back before or after it is answered, or once the result is
 * shown, closing it or not.
 */
type Leaves =
  | { during: number; back: 'before the answer' | 'after the answer' }
  | 'with the result shown'
  | 'after closing it'

describe('AC-15: the result of a run survives leaving the page', () => {
  // Kills: a merchant signed out in the middle who is never told how many were approved; a run that keeps a shape the
  // page does not read; a result told again at every visit, or after it was closed; counts kept only when the run
  // ends, so a page reloaded in the middle keeps nothing; an Inbox that reads only as it opens, so a merchant back
  // before the request in flight was answered is told nothing.
  it('AC-15: property: for any answers, a run whose result was not closed, whether it ended before the page went or after, is told once by the next Inbox, or by the one the merchant came back to while it ended, with every count and that the page was left; while it goes the counts so far are kept, the rest not confirmed; one whose result was closed leaves nothing', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc
          .array(
            fc.constantFrom<Fate>('done', 'done', 'changed', 'decided', 'failed', 'signed out'),
            { minLength: 1, maxLength: 6 },
          )
          .chain((fates) => {
            const answered = fates.indexOf('signed out') + 1 || fates.length
            return fc.tuple(
              fc.constant(fates),
              fc.oneof(
                fc.record({
                  during: fc.integer({ min: 1, max: answered }),
                  back: fc.constantFrom('before the answer' as const, 'after the answer' as const),
                }),
                fc.constantFrom<Leaves>('with the result shown', 'after closing it'),
              ),
            )
          }),
        async ([fates, leaves]) => {
          sessionStorage.clear()
          const during = typeof leaves === 'object' ? leaves.during : null
          const idsOf = (fate: Fate) =>
            fates.flatMap((f, i) => (f === fate ? [`copy-${i + 1}`] : []))
          let answer: () => void = () => undefined
          const api = fakeInboxApi(
            fates.map((_, i) => copyRow(i + 1)),
            {
              changed: new Set(idsOf('changed')),
              decided: new Set(idsOf('decided')),
              signedOut: new Set(idsOf('signed out')),
              failed: new Map(idsOf('failed').map((id) => [id, 'The product could not be saved'])),
              hold: (nth) =>
                nth === during ? new Promise<void>((resolve) => (answer = resolve)) : undefined,
            },
          )
          const counts = countsOf(fates, during)
          const { rerender, unmount } = renderWithProviders(<InboxPage />)
          try {
            await openImportTab()
            await openApproveAll()
            confirmBulk()
            let sentence: string | null = null
            let midway: unknown = null
            let comingBack = false
            if (typeof leaves === 'object') {
              await sent(api, leaves.during)
              midway = kept()
              rerender(<></>)
              if (leaves.back === 'before the answer') {
                comingBack = true
                rerender(<InboxPage />)
                await screen.findByTestId('admin-inbox-tab-import')
                await settle()
              }
              await act(async () => answer())
            } else {
              await bulkResult(5000)
              const result = screen.getByTestId('admin-inbox-bulk-result')
              sentence = result.querySelector('p')!.textContent
              if (leaves === 'after closing it') {
                const close = within(screen.getByRole('dialog'))
                  .getAllByRole('button', { name: 'Close' })
                  .find((el) => el.querySelector('svg') === null)!
                fireEvent.click(close)
                await settle()
              }
              rerender(<></>)
            }
            await settle()
            const left = comingBack ? undefined : kept()

            if (!comingBack) {
              rerender(<InboxPage />)
              await screen.findByTestId('admin-inbox-tab-import')
              await settle()
            }
            const told = lastRun()?.textContent ?? null
            const after = kept()
            rerender(<></>)
            rerender(<InboxPage />)
            await screen.findByTestId('admin-inbox-tab-import')
            await settle()

            const closed = leaves === 'after closing it'
            const keptOf = (c: Counts) => ({ verb: 'approve', userId: 'admin-1', ...c })
            // Mid-run, what was kept as the request in flight went; after the run, what the page found unless the
            // merchant was already back on it, which read it then.
            expect([midway, left]).toEqual([
              during === null ? null : keptOf(countsOf(fates, during - 1)),
              comingBack ? undefined : closed ? null : keptOf(counts),
            ])
            expect(told === null).toBe(closed)
            const says = [
              ...partsOf(counts),
              ...(sentence === null ? [] : [sentence]),
              'The run ended when this page was left.',
            ]
            expect(
              says.filter((part) => !closed && !told!.includes(part)),
              told ?? 'nothing told',
            ).toEqual([])
            expect([after, kept(), lastRun()]).toEqual([null, null, null])
          } finally {
            unmount()
            vi.unstubAllGlobals()
          }
        },
      ),
      {
        numRuns: 15,
        endOnFailure: true,
        examples: [
          [[['done', 'signed out', 'done'], 'with the result shown']],
          [[['done', 'changed', 'done'], { during: 2, back: 'after the answer' }]],
          [[['done', 'decided', 'done'], { during: 2, back: 'before the answer' }]],
          [[['decided', 'failed'], 'after closing it']],
        ],
      },
    )
  }, 120_000)
})

describe('AC-15: the kept result belongs to the admin who ran it', () => {
  // Kills: the next admin to sign in on the tab told the previous one's result as their own; the same admin not told
  // of a run their lost session ended.
  it.each([
    ['admin-1', true],
    ['admin-2', false],
  ] as const)(
    'AC-15: a run admin-1 left unclosed, ended by their lost session, is told to %s signing in next on the tab: %s; nothing is kept after that visit either way',
    async (next, toldThem) => {
      let me = 'admin-1'
      fakeInboxApi([1, 2, 3].map(copyRow), { signedOut: new Set(['copy-2']), me: () => me })
      const first = renderWithProviders(<InboxPage />)
      await openImportTab()
      await openApproveAll()
      confirmBulk()
      await bulkResult(5000)
      first.unmount()

      me = next
      renderWithProviders(<InboxPage />)
      await screen.findByTestId('admin-inbox-tab-import')
      await settle()

      const told = lastRun()?.textContent ?? ''
      expect(['Approved 1.', '2 not confirmed:'].filter((part) => told.includes(part))).toEqual(
        toldThem ? ['Approved 1.', '2 not confirmed:'] : [],
      )
      expect(kept()).toBeNull()
    },
    20_000,
  )
})
