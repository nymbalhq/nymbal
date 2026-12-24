import { isDeepStrictEqual } from 'node:util'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { sameArguments } from './proposals.js'

// Whether a call under a used key repeats the arguments its row keeps. The stored side is JSON read back from the row;
// the sent side is what the agent's transport parsed, in any key order.

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
type Args = Record<string, Json>

const stored = (value: unknown) => JSON.parse(JSON.stringify(value)) as Args

const args = fc
  .dictionary(fc.string({ maxLength: 6 }), fc.jsonValue({ maxDepth: 3 }), { maxKeys: 5 })
  .map(stored)

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** A key `object` does not have. */
function unused(object: object): string {
  let key = 'extra'
  while (Object.hasOwn(object, key)) key += '_'
  return key
}

/** The same JSON with every object's keys turned round, or rotated by `turn`, and an undefined field added to each. */
function resent(value: unknown, turn: number, withUndefined: boolean): unknown {
  if (Array.isArray(value)) return value.map((one) => resent(one, turn, withUndefined))
  if (!isObject(value)) return value
  const entries = Object.entries(value).map(
    ([key, inner]) => [key, resent(inner, turn, withUndefined)] as [string, unknown],
  )
  if (withUndefined) entries.push([unused(value), undefined])
  const at = entries.length === 0 ? 0 : turn % entries.length
  const turned = [...entries.slice(at), ...entries.slice(0, at)]
  return Object.fromEntries(turn % 2 === 0 ? turned.reverse() : turned)
}

/** Every object and array in `value`, outermost first. */
function containers(value: unknown): Array<unknown[] | Record<string, unknown>> {
  if (Array.isArray(value)) return [value, ...value.flatMap(containers)]
  return isObject(value) ? [value, ...Object.values(value).flatMap(containers)] : []
}

const EDITS = ['replace', 'as text', 'rename', 'drop', 'add null', 'swap'] as const

/** A copy of `value` with one edit somewhere in it, or null where the edit has nothing to change. */
function edited(
  value: Args,
  edit: (typeof EDITS)[number],
  where: number,
  other: Json,
): Args | null {
  const copy = stored(value)
  const all = containers(copy)
  const at = all[where % all.length]!
  const keys = Object.keys(at)
  const key = keys[where % Math.max(keys.length, 1)]
  if (edit === 'add null') {
    if (Array.isArray(at)) at.push(null)
    else at[unused(at)] = null
    return copy
  }
  if (key === undefined) return null
  const target = at as Record<string, unknown>
  const old = target[key]
  if (edit === 'replace') target[key] = other
  if (edit === 'as text') target[key] = typeof old === 'string' ? [old] : JSON.stringify(old)
  if (edit === 'drop' || edit === 'rename') {
    if (Array.isArray(at)) at.splice(Number(key), 1)
    else {
      delete at[key]
      if (edit === 'rename') at[unused({ ...at, [key]: old })] = old
    }
  }
  if (edit === 'swap') {
    if (!Array.isArray(at)) return null
    const next = String((Number(key) + 1) % at.length)
    target[key] = target[next]
    target[next] = old
  }
  return copy
}

describe('sameArguments', () => {
  it('AC-3: property: arguments are the same as themselves read back from JSON, with keys in another order at any depth, and with undefined fields added', () => {
    fc.assert(
      fc.property(args, fc.nat({ max: 20 }), fc.boolean(), (kept, turn, withUndefined) => {
        const sent = resent(kept, turn, withUndefined) as Args

        expect(sameArguments(kept, sent)).toBe(true)
        expect(sameArguments(stored(sent), kept)).toBe(true)
      }),
      { numRuns: 200 },
    )
  })

  it('AC-3: property: arguments with one value, key or array position changed at any depth are not the same, whatever the order of their keys', () => {
    fc.assert(
      fc.property(
        args,
        fc.constantFrom(...EDITS),
        fc.nat({ max: 60 }),
        fc.jsonValue({ maxDepth: 1 }).map((value) => JSON.parse(JSON.stringify(value)) as Json),
        fc.nat({ max: 20 }),
        (kept, edit, where, other, turn) => {
          const changed = edited(kept, edit, where, other)
          fc.pre(changed !== null && !isDeepStrictEqual(changed, kept))

          expect(sameArguments(kept, resent(changed, turn, false) as Args)).toBe(false)
        },
      ),
      {
        numRuns: 300,
        examples: [
          [{ ids: ['a', 'b'] }, 'swap', 1, null, 0],
          [{ delta: 5 }, 'as text', 0, null, 0],
          [{ delta: 5 }, 'add null', 0, null, 0],
          [{ variants: [{ sku: 'a', priceMinor: 100 }] }, 'replace', 2, 101, 0],
        ],
      },
    )
  })
})
