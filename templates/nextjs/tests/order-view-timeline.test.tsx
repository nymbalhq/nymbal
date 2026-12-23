// @vitest-environment jsdom
import fc from 'fast-check'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { OrderTimelineEntry, ShopperOrder } from '@nymbalhq/types'
import { ORDER_TIMELINE_KINDS } from '@nymbalhq/types'
import { OrderEmailPrompt } from '@/app/(shopper)/order/[orderNumber]/OrderEmailPrompt'
import { OwnOrderLinkForm } from '@/app/(shopper)/order/[orderNumber]/OrderLinkForm'
import { OrderView } from '@/app/(shopper)/order/[orderNumber]/OrderView'

// The guest order page as the server renders it, then its two forms in the browser. The timeline element renders nothing for no entries, so a host
// rendered anyway is an empty block with a margin above the summary.

const ADDRESS = {
  firstName: 'Ada',
  lastName: 'Lovelace',
  addressLine1: '1 Analytical Row',
  city: 'London',
  region: 'Greater London',
  postalCode: 'N1 1AA',
  country: 'GB',
}

function orderWith(timeline: OrderTimelineEntry[] | undefined): ShopperOrder {
  return {
    orderNumber: 'NYM-1001',
    status: 'confirmed',
    shippingAddress: ADDRESS,
    lineItems: [
      {
        variantId: 'var-1',
        productId: 'prod-1',
        productName: 'Mug',
        variantName: 'Blue',
        sku: 'MUG-BLUE',
        qty: 1,
        unitPriceMinor: 1200,
        lineSubtotalMinor: 1200,
        lineTaxMinor: 0,
        lineTotalMinor: 1200,
        imageUrl: '',
      },
    ],
    subtotalMinor: 1200,
    taxTotalMinor: 0,
    shippingTotalMinor: 0,
    discountTotalMinor: 0,
    totalMinor: 1200,
    currency: 'GBP',
    createdAt: '2026-11-01T10:00:00.000Z',
    ...(timeline !== undefined && { timeline }),
  }
}

/** How many timeline elements the server HTML holds. */
function timelinesIn(html: string): number {
  return html.match(/<nymbal-order-timeline[\s>]/g)?.length ?? 0
}

const anEntry: fc.Arbitrary<OrderTimelineEntry> = fc.record({
  kind: fc.constantFrom(...ORDER_TIMELINE_KINDS),
  at: fc
    .date({
      min: new Date('2020-01-01T00:00:00Z'),
      max: new Date('2030-01-01T00:00:00Z'),
      noInvalidDate: true,
    })
    .map((d) => d.toISOString()),
})

describe('the guest order page renders the timeline only when the order has an entry', () => {
  // The server has neither: a page that reads one while it renders is a 500 there.
  beforeEach(() => {
    vi.stubGlobal('window', undefined)
    vi.stubGlobal('document', undefined)
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('AC-6: an order whose timeline is [] or absent renders no nymbal-order-timeline', () => {
    const counts = [[], undefined].map((timeline) =>
      timelinesIn(renderToStaticMarkup(<OrderView order={orderWith(timeline)} />)),
    )
    expect(counts).toEqual([0, 0])
  })

  it('AC-6: property: an order with one or more entries renders exactly one nymbal-order-timeline, and one fewer when its entries are taken away', () => {
    fc.assert(
      fc.property(fc.array(anEntry, { minLength: 1, maxLength: 7 }), (entries) => {
        const withEntries = timelinesIn(
          renderToStaticMarkup(<OrderView order={orderWith(entries)} />),
        )
        const without = timelinesIn(renderToStaticMarkup(<OrderView order={orderWith([])} />))
        expect(withEntries).toBe(1)
        expect(without).toBe(withEntries - 1)
      }),
      { numRuns: 20 },
    )
  })
})

// The page's two forms in the browser: the expired key's email prompt and "send me my order link", with the client's
// two calls held open.

const api = vi.hoisted(() => ({
  get: (..._args: unknown[]): Promise<unknown> => Promise.resolve(),
  requestLink: (..._args: unknown[]): Promise<unknown> => Promise.resolve(),
}))
vi.mock('@/lib/client', () => ({
  getNymbalClient: () => ({
    orders: {
      get: (...args: unknown[]) => api.get(...args),
      requestLink: (...args: unknown[]) => api.requestLink(...args),
    },
  }),
}))
vi.mock('@/app/(shopper)/order/[orderNumber]/OwnerRedirect', () => ({ OwnerRedirect: () => null }))
vi.mock('@/app/(shopper)/order/[orderNumber]/actions', () => ({
  orderPageAction: () => Promise.resolve(null),
}))

describe('each form of the order page sends once', () => {
  beforeEach(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true))
  afterEach(() => vi.unstubAllGlobals())

  const FORMS = [
    {
      id: 'order-email-submit',
      element: <OrderEmailPrompt orderNumber="NYM-1001" orderKey="k-1" />,
      call: (email: string) => ['get', 'NYM-1001', { key: 'k-1', email }],
      shown: 'order-number',
    },
    {
      id: 'order-link-submit',
      element: <OwnOrderLinkForm />,
      call: (email: string) => ['requestLink', { orderNumber: 'NYM-1001', email }],
      shown: 'order-link-sent',
    },
  ]

  // Kills: a form with no guard while its call is in flight, so a double click reads the order, or mails its link,
  // twice.
  for (const form of FORMS) {
    it(`AC-9: property: ${form.id}: k = 2-6 submits (clicks and requestSubmit()), in one task or after a render, while the first call is held send one call carrying what was typed, and ${form.shown} then shows`, async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.array(fc.record({ submit: fc.boolean(), rendered: fc.boolean() }), {
            minLength: 1,
            maxLength: 5,
          }),
          fc.stringMatching(/^[a-z]{1,8}$/),
          async (extras, user) => {
            const email = `${user}@e2e.test`
            const sent: unknown[][] = []
            const releases: Array<() => void> = []
            const hold =
              (name: string, answer?: unknown) =>
              (...args: unknown[]) => {
                sent.push([name, ...args])
                return new Promise((resolve) => releases.push(() => resolve(answer)))
              }
            api.get = hold('get', orderWith([]))
            api.requestLink = hold('requestLink')
            const host = document.createElement('div')
            document.body.replaceChildren(host)
            const root = createRoot(host)
            await act(async () => root.render(form.element))
            try {
              const button = host.querySelector<HTMLButtonElement>(`[data-testid="${form.id}"]`)!
              const formEl = button.form!
              for (const input of formEl.querySelectorAll<HTMLInputElement>('input[required]')) {
                input.value = input.name === 'email' ? email : 'NYM-1001'
              }
              const press = (submit: boolean) => (submit ? formEl.requestSubmit() : button.click())
              // Presses with no render between them share one act, as they share one task in a browser.
              const tasks: boolean[][] = [[false]]
              for (const { submit, rendered } of extras) {
                if (rendered) tasks.push([submit])
                else tasks.at(-1)!.push(submit)
              }
              for (const task of tasks) await act(async () => task.forEach(press))
              await act(async () => releases.forEach((release) => release()))

              expect(sent, `${extras.length + 1} submits`).toEqual([form.call(email)])
              expect(host.querySelectorAll(`[data-testid="${form.shown}"]`)).toHaveLength(1)
              expect(host.querySelector(`[data-testid="${form.id}"]`)).toBeNull()
            } finally {
              await act(async () => root.unmount())
            }
          },
        ),
        { numRuns: 20 },
      )
    })
  }
})
