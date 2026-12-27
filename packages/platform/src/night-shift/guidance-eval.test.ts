import { describe, expect, it } from 'vitest'
import { GUIDANCE_CASES } from './guidance-eval.js'
import { GUIDED_JOBS } from './guidance.js'
import { sourceDates, sourceNumbers, unsourcedNumbers } from './numbers.js'

// The guidance cases as data: every guided job covered, refunds-reviews requiring a sizing word, and each seeded
// insight's summary quoting only numbers its facts hold.

interface CaseLike {
  id: string
  insight: {
    job: string
    summary: string
    facts: Record<string, string | number | null>
  }
  facts: ReadonlyArray<string | readonly string[]>
}
const CASES = GUIDANCE_CASES as readonly CaseLike[]

const byId = (id: string): CaseLike => {
  const found = CASES.find((c) => c.id === id)
  if (found === undefined) throw new Error(`no case ${id}`)
  return found
}
const optionsOf = (fact: string | readonly string[]) => (typeof fact === 'string' ? [fact] : fact)

describe('AC-1: the guidance cases', () => {
  it('AC-1: every guided job has a case', () => {
    expect(GUIDED_JOBS.filter((job) => !CASES.some((c) => c.insight.job === job))).toEqual([])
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

  it('AC-1: refunds-reviews requires "small" or "sizing"', () => {
    const refunds = byId('refunds-reviews')

    expect(
      refunds.facts.map((f) =>
        optionsOf(f)
          .map((o) => o.toLowerCase())
          .sort(),
      ),
    ).toContainEqual(['sizing', 'small'])
  })
})
