import { screen, within } from '@testing-library/react'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ProposalTarget, ProposalView } from '@nymbalhq/types'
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

// Approve all, from the Inbox's Import copy tab, over a fake admin API: some of the copy cannot be applied, and the
// result tells the merchant which products to look at. The page, the dialog and the run are the real ones.

afterEach(() => {
  vi.unstubAllGlobals()
})

/** What becomes of one waiting row: applied, or failed with the store's message; its product there or not. */
interface Row {
  name: string
  gone: boolean
  message: string | null
}

const rowArb: fc.Arbitrary<Row> = fc.record({
  name: fc.stringMatching(/^[A-Z][a-z]{2,9} (Mug|Lamp|Bag)$/),
  gone: fc.boolean(),
  message: fc.option(fc.constantFrom('product not found', 'The product could not be saved'), {
    nil: null,
  }),
})

function viewOf(row: Row, n: number): ProposalView {
  const id = `prod-${n}`
  const target: ProposalTarget = row.gone
    ? { state: 'gone', kind: 'product', id }
    : {
        state: 'found',
        kind: 'product',
        id,
        label: row.name,
        facts: [{ label: 'Status', kind: 'value', value: 'active' }],
      }
  return { ...copyRow(n), action: 'Update product', target }
}

describe('AC-10: Approve all names the products it could not change', () => {
  // Kills: a result that lists the proposals' ids, one name against another row's message, and a deleted product shown
  // as nothing at all.
  it('AC-10: property: for any rows waiting, each failed one reads its product’s name, or "A product no longer in the store" when it was gone as the dialog opened, and the store’s message, or that the product is gone when the store answered it was not found, in the order sent; no proposal’s id is in the result', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(rowArb, { minLength: 1, maxLength: 6 }), async (rows) => {
        const views = rows.map((row, i) => viewOf(row, i + 1))
        const failed = new Map(
          rows.flatMap((row, i) => (row.message === null ? [] : [[views[i]!.id, row.message]])),
        )
        const api = fakeInboxApi(views, { failed })
        const { unmount } = renderWithProviders(<InboxPage />)
        try {
          await openImportTab()
          await settle()
          await openApproveAll()
          confirmBulk()
          const said = await bulkResult()

          const lines = within(screen.getByTestId('admin-inbox-bulk-result'))
            .queryAllByRole('listitem')
            .map((el) => (el.textContent ?? '').replace(/\s+/g, ' ').trim())
          const expected = rows
            .filter((row) => row.message !== null)
            .map((row) => {
              const name = row.gone ? 'A product no longer in the store' : row.name
              if (row.message !== 'product not found') return `${name}: ${row.message}`
              return row.gone ? name : `${name}: no longer in the store`
            })
          expect(api.posts).toEqual(views.map((view) => view.id))
          expect(lines).toEqual(expected)
          expect(views.filter((view) => said.includes(view.id))).toEqual([])
          expect(said).toContain(`Approved ${rows.length - expected.length}.`)
        } finally {
          unmount()
          vi.unstubAllGlobals()
        }
      }),
      {
        numRuns: 8,
        endOnFailure: true,
        examples: [
          [
            [
              { name: 'Ceramic Mug', gone: false, message: 'The product could not be saved' },
              { name: 'Desk Lamp', gone: false, message: null },
              { name: 'Harbour Bag', gone: true, message: 'product not found' },
            ],
          ],
        ],
      },
    )
  }, 60_000)
})
