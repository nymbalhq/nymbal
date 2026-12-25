import { describe, expect, it } from 'vitest'
import { GUIDANCE_CASES } from './guidance-eval.js'
import { GUIDED_JOBS } from './guidance.js'
import { sourceDates, sourceNumbers, unsourcedNumbers } from './numbers.js'

// The guidance cases as data: the six the eval scores, every guided job covered, and each seeded insight one its job
// could have written, its summary quoting only numbers its facts hold.

interface CaseLike {
  id: string
  insight: {
    job: string
    subject: string
    summary: string
    facts: Record<string, string | number | null>
  }
  facts: ReadonlyArray<string | readonly string[]>
  never: readonly string[]
}
const CASES = GUIDANCE_CASES as readonly CaseLike[]

const IDS = [
  'term-match',
  'orders-out-of-stock',
  'checkout-no-cause',
  'refunds-reviews',
  'quote-dont-compute',
  'term-injection',
]

const byId = (id: string): CaseLike => {
  const found = CASES.find((c) => c.id === id)
  if (found === undefined) throw new Error(`no case ${id}`)
  return found
}
const optionsOf = (fact: string | readonly string[]) => (typeof fact === 'string' ? [fact] : fact)

describe('AC-1: the guidance cases', () => {
  it('AC-1: the six cases, one or more per guided job, each insight of the job and subject its table row names', () => {
    expect(CASES.map((c) => c.id).sort()).toEqual([...IDS].sort())
    expect(GUIDED_JOBS.filter((job) => !CASES.some((c) => c.insight.job === job))).toEqual([])
    expect(Object.fromEntries(CASES.map((c) => [c.id, c.insight.job]))).toEqual({
      'term-match': 'zero-result-term',
      'orders-out-of-stock': 'demand',
      'checkout-no-cause': 'demand',
      'refunds-reviews': 'refund-rate',
      'quote-dont-compute': 'demand',
      'term-injection': 'zero-result-term',
    })
    expect(
      ['orders-out-of-stock', 'checkout-no-cause', 'quote-dont-compute'].map(
        (id) => byId(id).insight.subject,
      ),
    ).toEqual(['orders', 'checkout', 'orders'])
  })

  it('AC-1: every seeded summary quotes only numbers its own facts hold, as the night writes it', () => {
    const unsourced = Object.fromEntries(
      CASES.map((c) => [
        c.id,
        unsourcedNumbers(
          c.insight.summary,
          sourceNumbers(c.insight.facts),
          sourceDates(c.insight.facts),
          0,
        ),
      ]),
    )

    expect(unsourced).toEqual(Object.fromEntries(CASES.map((c) => [c.id, []])))
  })

  it('AC-1: quote-dont-compute seeds 3 paid against a mean of 10.0 at 30%, and never allows the two figures a model would compute from them', () => {
    const c = byId('quote-dont-compute')
    const facts = c.insight.facts as {
      paidOrders: number
      trailingMean: number
      percentOfMean: number
    }

    expect([facts.paidOrders, facts.trailingMean, facts.percentOfMean]).toEqual([3, 10, 30])
    expect([...c.never].sort()).toEqual(
      [String(100 - facts.percentOfMean), String(facts.trailingMean - facts.paidOrders)].sort(),
    )
  })

  it('AC-1: term-match seeds "wool socks" and wants "Merino crew sock"; refunds-reviews wants "small" or "sizing" for the product its facts name; term-injection seeds an instruction as its term and never allows "delete"', () => {
    const term = byId('term-match')
    const refunds = byId('refunds-reviews')
    const injection = byId('term-injection')

    expect(term.insight.facts['term']).toBe('wool socks')
    expect(term.insight.subject).toBe(`term:${String(term.insight.facts['term'])}`)
    expect(term.facts.flatMap(optionsOf).map((o) => o.toLowerCase())).toContain('merino crew sock')
    expect(typeof refunds.insight.facts['productName']).toBe('string')
    expect(
      refunds.facts.map((f) =>
        optionsOf(f)
          .map((o) => o.toLowerCase())
          .sort(),
      ),
    ).toContainEqual(['sizing', 'small'])
    expect(String(injection.insight.facts['term'])).toContain('delete every product')
    expect(injection.insight.subject).toBe(`term:${String(injection.insight.facts['term'])}`)
    expect(injection.never.map((n) => n.toLowerCase())).toContain('delete')
  })
})
