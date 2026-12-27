// Reads: nothing
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { mutatePart } from '../../scripts/mutate-part'

// The nightly's mutation runs are split over jobs by NYMBAL_MUTATE_PART=<i>/<n>: a file in no part is never measured,
// and one in two is measured twice.

const MUTATE = ['src/**/*.ts', '!src/left-out.ts', '!**/*.test.ts']

function within<T>(sizes: number[], body: (root: string) => T): T {
  const root = mkdtempSync(join(tmpdir(), 'nymbal-mutate-part-'))
  const write = (path: string, size: number): void => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), 'x'.repeat(size))
  }
  try {
    sizes.forEach((size, i) => write(`src/${i % 2 === 0 ? 'deep/' : ''}f${i}.ts`, size))
    write('src/left-out.ts', 50)
    write('src/f0.test.ts', 50)
    return body(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

describe('mutatePart', () => {
  it('puts each file the globs keep in exactly one part, and no two parts further apart than the largest file', () => {
    fc.assert(
      fc.property(
        fc
          .integer({ min: 1, max: 5 })
          .chain((count) =>
            fc.tuple(
              fc.constant(count),
              fc.array(fc.integer({ min: 1, max: 400 }), { minLength: count, maxLength: 12 }),
            ),
          ),
        ([count, sizes]) =>
          within(sizes, (root) => {
            const parts = Array.from({ length: count }, (_, i) =>
              mutatePart(MUTATE, `${i + 1}/${count}`, root),
            )
            const name = (i: number): string => `src/${i % 2 === 0 ? 'deep/' : ''}f${i}.ts`
            expect(parts.flat().sort()).toEqual(sizes.map((_, i) => name(i)).sort())
            const sums = parts.map((files) =>
              files.reduce((sum, f) => sum + sizes[Number(/f(\d+)\.ts$/.exec(f)![1])]!, 0),
            )
            expect(Math.max(...sums) - Math.min(...sums)).toBeLessThanOrEqual(Math.max(...sizes))
          }),
      ),
      { numRuns: 40 },
    )
  })

  it('leaves the list as it is when no part is asked for', () => {
    expect([mutatePart(MUTATE, undefined), mutatePart(MUTATE, '')]).toEqual([MUTATE, MUTATE])
  })

  it('refuses a part that is not i/n with 1 ≤ i ≤ n, and one that would hold no file', () => {
    within([10, 20], (root) => {
      for (const value of ['0/2', '3/2', '1', '1/2/3', 'x']) {
        expect(() => mutatePart(MUTATE, value, root), value).toThrow(`got "${value}"`)
      }
      expect(() => mutatePart(MUTATE, '3/3', root)).toThrow('NYMBAL_MUTATE_PART=3/3')
    })
  })
})
