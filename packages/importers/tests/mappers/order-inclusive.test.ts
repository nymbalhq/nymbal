import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { OrderImportInput } from '@nymbalhq/platform'
import { mapOrder } from '../../src/woocommerce/mappers/order.js'
import type { WcOrder } from '../../src/woocommerce/client.js'
import {
  CURRENCIES,
  moneyDraft,
  orderMoney,
  sourceFigures,
} from '../integration/support/wc-orders.js'
import {
  importedMoney,
  moneyOf,
  orderRecord,
  withPricesIncludeTax,
} from '../integration/support/wc-inclusive.js'

// An order placed at tax-inclusive prices imports as an inclusive order: lines at the prices the shopper paid, tax
// inside them, WooCommerce's total. An order at exclusive prices imports exactly as before. Orders that add up
// (wc-orders.ts) in currencies with 0, 2 and 3 minor digits; the store's own currency is GBP throughout.

const STATUSES = [
  'pending',
  'processing',
  'on-hold',
  'completed',
  'cancelled',
  'refunded',
  'failed',
]
const LINE_REFS = [
  { productId: 100, variationId: 0, sku: 'TEE-1' },
  { productId: 101, variationId: 0, sku: 'CAP-1' },
]
const PRODUCTS = { 100: 'p-100', 101: 'p-101' }
const sum = (xs: number[]) => xs.reduce((n, x) => n + x, 0)

/** The mapped order without what differs on every call: its new id and the time it was read. */
function stable(input: OrderImportInput): unknown {
  const { orderId: _orderId, metadata, ...rest } = input
  const { syncedAt: _syncedAt, ...woo } = (metadata?.['woocommerce'] ?? {}) as Record<
    string,
    unknown
  >
  return { ...rest, metadata: { ...metadata, woocommerce: woo } }
}

describe('orders placed at tax-inclusive prices', () => {
  it("AC-1: property: for inclusive orders that add up in GBP, USD, JPY and KWD, the total is WooCommerce's, subtotal − discount + shipping = total, the subtotal is the sum of the lines, each product line's total and subtotal hold their tax and its unit price is the gross subtotal over the quantity, each fee is whole, the tax total is WooCommerce's and the line and shipping tax, and the order is flagged inclusive", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...CURRENCIES),
        moneyDraft,
        fc.constantFrom(...STATUSES),
        (currency, draft, status) => {
          const money = withPricesIncludeTax(orderMoney(draft, currency, LINE_REFS), currency, true)
          const wc = orderRecord(4242, { currency, status, ...money })
          const src = sourceFigures(wc, currency)
          const mapped = mapOrder(wc as unknown as WcOrder, null, PRODUCTS, 'GBP')
          const lines = mapped.lineItems

          expect({
            identity: mapped.subtotalMinor - mapped.discountTotalMinor + mapped.shippingTotalMinor,
            subtotal: mapped.subtotalMinor,
            tax: mapped.taxTotalMinor,
            money: moneyOf(mapped),
          }).toEqual({
            identity: src.total,
            subtotal: sum(lines.map((l) => l.lineSubtotalMinor)),
            tax: sum(lines.map((l) => l.lineTaxMinor)) + src.shippingTax,
            money: importedMoney(wc, currency),
          })
        },
      ),
      { numRuns: 300 },
    )
  })

  it("AC-2: property: for the same orders with prices_include_tax false or absent, the mapping is today's field for field (every amount net of its tax), subtotal − discount + shipping + tax = total, false maps as absent does, and the order is not flagged inclusive", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...CURRENCIES),
        moneyDraft,
        fc.constantFrom(...STATUSES),
        fc.constantFrom(false, undefined),
        (currency, draft, status, flag) => {
          const money = orderMoney(draft, currency, LINE_REFS)
          const wc = orderRecord(4242, {
            currency,
            status,
            ...withPricesIncludeTax(money, currency, flag),
          })
          const absent = orderRecord(4242, {
            currency,
            status,
            ...withPricesIncludeTax(money, currency, undefined),
          })
          const mapped = mapOrder(wc as unknown as WcOrder, null, PRODUCTS, 'GBP')
          const unflagged = mapOrder(absent as unknown as WcOrder, null, PRODUCTS, 'GBP')

          expect({
            identity:
              mapped.subtotalMinor -
              mapped.discountTotalMinor +
              mapped.shippingTotalMinor +
              mapped.taxTotalMinor,
            money: moneyOf(mapped),
            whole: stable(mapped),
          }).toEqual({
            identity: sourceFigures(wc, currency).total,
            money: importedMoney(wc, currency),
            whole: stable(unflagged),
          })
        },
      ),
      { numRuns: 300 },
    )
  })

  it('an inclusive line of quantity 0 imports with a unit price of 0 beside a line whose unit is its gross subtotal over its quantity', () => {
    const line = (id: number, quantity: number, subtotal: string, tax: string) => ({
      id,
      product_id: 100,
      variation_id: 0,
      name: `line ${id}`,
      sku: 'TEE-1',
      quantity,
      price: quantity > 0 ? Number(subtotal) / quantity : 0,
      subtotal,
      subtotal_tax: tax,
      total: subtotal,
      total_tax: tax,
    })
    const wc = orderRecord(4243, {
      prices_include_tax: true,
      line_items: [line(1, 2, '10.00', '2.00'), line(2, 0, '0.00', '0.00')],
      total: '12.00',
      total_tax: '2.00',
    })
    const mapped = mapOrder(wc as unknown as WcOrder, null, PRODUCTS, 'GBP')

    expect(mapped.lineItems.map((l) => [l.qty, l.unitPriceMinor, l.lineSubtotalMinor])).toEqual([
      [2, 600, 1200],
      [0, 0, 0],
    ])
  })
})
