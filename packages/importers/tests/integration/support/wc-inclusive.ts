import { decimal, parseMinor, type Rec, type TestCurrency } from './wc-orders.js'

// WooCommerce writes an order's line, shipping and fee amounts net of tax, each beside its own tax, whether or not the
// shop's prices included tax; `prices_include_tax` says which prices the shopper saw, and `discount_tax` is the tax a
// coupon took off. `importedMoney` is what an imported order says it was charged, read from the source with the
// test's own decimal parse: net lines for an order at exclusive prices, gross ones (each amount plus its tax) for an
// order at inclusive prices. Imports nothing of the importer or the platform.

/** A whole WooCommerce order around `fields` (its money from `orderMoney`), as the REST API answers it. */
export function orderRecord(id: number, fields: Rec): Rec {
  const blank = {
    first_name: '',
    last_name: '',
    company: '',
    address_1: '',
    address_2: '',
    city: '',
    state: '',
    postcode: '',
    phone: '',
  }
  return {
    id,
    number: String(id),
    status: 'completed',
    currency: 'GBP',
    date_created: '2024-02-01T12:00:00',
    customer_id: 0,
    billing: { ...blank, country: 'GB', email: `buyer-${id}@example.com` },
    shipping: { ...blank, country: '' },
    line_items: [],
    shipping_lines: [],
    tax_lines: [],
    discount_total: '0',
    shipping_total: '0',
    total_tax: '0',
    total: '0',
    customer_note: '',
    meta_data: [],
    payment_method: 'stripe',
    ...fields,
  }
}

/**
 * `money` (from `orderMoney`) with `prices_include_tax` set to `flag` (left out when undefined) and the `discount_tax`
 * its lines imply: what each line's subtotal tax lost to the discount. The order still adds up either way.
 */
export function withPricesIncludeTax(
  money: Rec,
  currency: TestCurrency,
  flag: boolean | undefined,
): Rec {
  const m = (v: unknown) => parseMinor(String(v), currency)
  const lines = (money['line_items'] as Rec[]) ?? []
  const discountTax = lines.reduce((n, l) => n + m(l['subtotal_tax']) - m(l['total_tax']), 0)
  const out: Rec = { ...money, discount_tax: decimal(discountTax, currency) }
  if (flag !== undefined) out['prices_include_tax'] = flag
  return out
}

export interface MoneyLine {
  qty: number
  unitPriceMinor: number
  lineSubtotalMinor: number
  lineTaxMinor: number
  lineTotalMinor: number
}

/** An imported order's money: every line (product lines, then fees), the totals and whether its prices hold tax. */
export interface ImportedMoney {
  pricesIncludeTax: boolean
  lines: MoneyLine[]
  subtotalMinor: number
  discountTotalMinor: number
  shippingTotalMinor: number
  taxTotalMinor: number
  totalMinor: number
}

/** `n / q` rounded half up, for n ≥ 0 and q ≥ 1, in integers. */
export function roundHalfUp(n: number, q: number): number {
  return Math.floor((2 * n + q) / (2 * q))
}

/**
 * What the import of `order` must say it was charged. At exclusive prices: today's mapping, every amount net. At
 * inclusive prices: each line's subtotal and total, each shipping line and each fee with its tax added, the unit price
 * the gross subtotal over the quantity, the discount with its tax; the total and the tax total are WooCommerce's.
 */
export function importedMoney(order: Rec, currency: TestCurrency): ImportedMoney {
  const gross = order['prices_include_tax'] === true
  const m = (v: unknown) => parseMinor(String(v ?? '0'), currency)
  const withTax = (amount: unknown, tax: unknown) => m(amount) + (gross ? m(tax) : 0)
  const products = ((order['line_items'] as Rec[]) ?? []).map((l): MoneyLine => {
    const qty = l['quantity'] as number
    const subtotal = withTax(l['subtotal'], l['subtotal_tax'])
    return {
      qty,
      unitPriceMinor: gross ? roundHalfUp(subtotal, qty) : m(l['price']),
      lineSubtotalMinor: subtotal,
      lineTaxMinor: m(l['total_tax']),
      lineTotalMinor: withTax(l['total'], l['total_tax']),
    }
  })
  const fees = ((order['fee_lines'] as Rec[]) ?? []).map((f): MoneyLine => {
    const amount = withTax(f['total'], f['total_tax'])
    return {
      qty: 1,
      unitPriceMinor: amount,
      lineSubtotalMinor: amount,
      lineTaxMinor: m(f['total_tax']),
      lineTotalMinor: amount,
    }
  })
  const lines = [...products, ...fees]
  return {
    pricesIncludeTax: gross,
    lines,
    subtotalMinor: lines.reduce((n, l) => n + l.lineSubtotalMinor, 0),
    discountTotalMinor: withTax(order['discount_total'], order['discount_tax']),
    shippingTotalMinor: ((order['shipping_lines'] as Rec[]) ?? []).reduce(
      (n, s) => n + withTax(s['total'], s['total_tax']),
      0,
    ),
    taxTotalMinor: m(order['total_tax']),
    totalMinor: m(order['total']),
  }
}

/** The same fields of an imported order (the mapper's output or the stored order), read as `importedMoney` states them. */
export function moneyOf(order: {
  pricesIncludeTax?: boolean
  lineItems: MoneyLine[]
  subtotalMinor: number
  discountTotalMinor: number
  shippingTotalMinor: number
  taxTotalMinor: number
  totalMinor: number
}): ImportedMoney {
  return {
    pricesIncludeTax: order.pricesIncludeTax === true,
    lines: order.lineItems.map((l) => ({
      qty: l.qty,
      unitPriceMinor: l.unitPriceMinor,
      lineSubtotalMinor: l.lineSubtotalMinor,
      lineTaxMinor: l.lineTaxMinor,
      lineTotalMinor: l.lineTotalMinor,
    })),
    subtotalMinor: order.subtotalMinor,
    discountTotalMinor: order.discountTotalMinor,
    shippingTotalMinor: order.shippingTotalMinor,
    taxTotalMinor: order.taxTotalMinor,
    totalMinor: order.totalMinor,
  }
}
