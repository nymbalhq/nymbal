import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { addDays } from '../reports/time.js'
import type { UnitsSoldRow } from '../repositories/report-rollup.js'
import { NIGHT_SHIFT_JOBS, type NightShiftContext, type ReadDetectJob } from './jobs.js'

// The shipped jobs' decisions at their thresholds, called through `detect` on hand-built inputs. Every expected value
// is worked out here in whole numbers, so a floating-point quotient or product in the job cannot agree with it by luck.

const DATA_DAY = '2026-03-15'
const CTX: NightShiftContext = {
  runDay: addDays(DATA_DAY, 1),
  dataDay: DATA_DAY,
  now: new Date('2026-03-16T03:00:00Z'),
  timeZone: 'UTC',
}

function shipped<I>(id: string): ReadDetectJob<I> {
  const job = NIGHT_SHIFT_JOBS.find((j) => j.id === id)
  if (job === undefined || !('detect' in job)) throw new Error(`no read-detect job ${id}`)
  return job as ReadDetectJob<I>
}

// ---- stock-runway ---------------------------------------------------------------------------------------------------

const runway = shipped<{ windowDays: number; rows: UnitsSoldRow[] }>('stock-runway')

const row = (stock: number, unitsSold: number): UnitsSoldRow => ({
  variantId: 'v-1',
  productId: 'p-1',
  productName: 'Merino crew sock',
  sku: 'MCS-1',
  unitsSold,
  stock,
})

/** ⌊stock × window / units⌋ in whole numbers. */
const wholeDaysLeft = (stock: number, units: number, window: number) => {
  const product = stock * window
  return (product - (product % units)) / units
}

/** Stock, units and window whose runway is a whole number of days: the quotients a float rounds to just under. */
const exactRunway = fc
  .record({
    window: fc.integer({ min: 7, max: 28 }),
    perWindow: fc.integer({ min: 1, max: 17 }),
    days: fc.integer({ min: 1, max: 30 }),
  })
  .map(({ window, perWindow, days }) => ({
    stock: days * perWindow,
    units: window * perWindow,
    window,
  }))

const anyRunway = fc.record({
  stock: fc.integer({ min: 1, max: 300 }),
  units: fc.integer({ min: 3, max: 500 }),
  window: fc.integer({ min: 7, max: 28 }),
})

describe('stock-runway at its 14-day threshold', () => {
  // Defect: `stock / (units / window)` gives 13.999999999999998 for 9 in stock with 18 sold in 28 days, so a runway of
  // exactly 14 days fires and is told as 13; and 9 with 36 sold is told as 6 days for 7.
  it('AC-4: property: it drafts exactly when stock × window < 14 × units, and its daysLeft and sentence give the exact quotient rounded down; 9 in stock with 18 sold in 28 days drafts none', () => {
    fc.assert(
      fc.property(fc.oneof(anyRunway, exactRunway), ({ stock, units, window }) => {
        const drafts = runway.detect({ windowDays: window, rows: [row(stock, units)] }, CTX)
        const fires = stock * window < 14 * units
        expect(drafts.length).toBe(fires ? 1 : 0)
        if (!fires) return
        const left = wholeDaysLeft(stock, units, window)
        expect(drafts[0]!.facts['daysLeft']).toBe(left)
        expect(drafts[0]!.summary).toContain(
          `has ${left} ${left === 1 ? 'day' : 'days'} of stock left`,
        )
      }),
      {
        numRuns: 400,
        examples: [[{ stock: 9, units: 18, window: 28 }], [{ stock: 9, units: 36, window: 28 }]],
      },
    )
    expect(runway.detect({ windowDays: 28, rows: [row(9, 18)] }, CTX)).toEqual([])
  })
})

// ---- demand / checkout ----------------------------------------------------------------------------------------------

interface DemandInputs {
  paid: Map<string, number>
  started: Map<string, number>
  viewers: number
}
const demand = shipped<DemandInputs | null>('demand')

/** `total` spread over the seven days before the data day, as evenly as whole counts go. */
function week(total: number): Array<[string, number]> {
  const base = Math.floor(total / 7)
  return Array.from({ length: 7 }, (_, i) => [
    addDays(DATA_DAY, -(7 - i)),
    base + (i < total - base * 7 ? 1 : 0),
  ])
}

interface Checkout {
  paid: number
  started: number
  trailingPaid: number
  trailingStarted: number
}

function inputs(c: Checkout): DemandInputs {
  return {
    paid: new Map([...week(c.trailingPaid), [DATA_DAY, c.paid]]),
    started: new Map([...week(c.trailingStarted), [DATA_DAY, c.started]]),
    viewers: 0,
  }
}

const checkoutDrafts = (c: Checkout) =>
  demand.detect(inputs(c), CTX).filter((d) => d.subject === 'checkout')

/** Counts over both minimums (10 started on the day, 50 over the week), paid never above started. */
const anyCheckout = fc
  .record({
    started: fc.integer({ min: 10, max: 400 }),
    trailingStarted: fc.integer({ min: 50, max: 3000 }),
    paidShare: fc.double({ min: 0, max: 1, noNaN: true }),
    trailingShare: fc.double({ min: 0, max: 1, noNaN: true }),
  })
  .map(({ started, trailingStarted, paidShare, trailingShare }) => ({
    paid: Math.floor(started * paidShare),
    started,
    trailingPaid: Math.floor(trailingStarted * trailingShare),
    trailingStarted,
  }))

/** Days whose success rate is exactly 60 % of the week's: 5 × paid × trailingStarted = 3 × trailingPaid × started. */
const atSixtyPercent = fc
  .record({
    started: fc.integer({ min: 10, max: 200 }),
    paidShare: fc.double({ min: 0, max: 0.6, noNaN: true }),
    scale: fc.integer({ min: 1, max: 20 }),
  })
  .map(({ started, paidShare, scale }) => {
    const paid = Math.floor(started * paidShare)
    const m = Math.max(scale, Math.ceil(50 / (3 * started)))
    return { paid, started, trailingPaid: 5 * paid * m, trailingStarted: 3 * started * m }
  })

describe('demand / checkout at 60 % of the week’s success rate', () => {
  // Defect: `paid / started < 0.6 * (trailingPaid / trailingStarted)` is true for 7 of 20 against 35 of 60, which is
  // exactly 60 %, so the insight fires at its threshold.
  it('AC-6: property: for whole counts over both minimums it drafts checkout exactly when 5 × paid × trailingStarted < 3 × trailingPaid × started', () => {
    fc.assert(
      fc.property(fc.oneof(anyCheckout, atSixtyPercent), (c) => {
        const fires = 5 * c.paid * c.trailingStarted < 3 * c.trailingPaid * c.started
        expect(checkoutDrafts(c).length).toBe(fires ? 1 : 0)
      }),
      {
        numRuns: 400,
        examples: [[{ paid: 7, started: 20, trailingPaid: 35, trailingStarted: 60 }]],
      },
    )
  })

  it('AC-6: 7 of 20 against 35 of 60 drafts no checkout insight, and 6 of 20 drafts one', () => {
    const at = { paid: 7, started: 20, trailingPaid: 35, trailingStarted: 60 }
    const under = { ...at, paid: 6 }
    expect([checkoutDrafts(at).length, checkoutDrafts(under).length]).toEqual([0, 1])
    expect(checkoutDrafts(under)[0]!.facts['paidOrders']).toBe(under.paid)
  })
})
