import { globSync, statSync } from 'node:fs'
import { resolve } from 'node:path'

/**
 * One of n slices of a Stryker `mutate` list, for a run split over a matrix of jobs: NYMBAL_MUTATE_PART=<i>/<n>.
 * Unset, the list as it is. The slices are cut largest file first, each to the slice with the least source so far:
 * source size follows the mutant count closely enough that no job runs much longer than the others, and every job
 * cuts the same slices from the same checkout, so each file is mutated by exactly one.
 */
export function mutatePart(
  mutate: string[],
  value: string | undefined = process.env['NYMBAL_MUTATE_PART'],
  root: string = process.cwd(),
): string[] {
  if (value === undefined || value === '') return mutate
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(value)
  const [index, count] = [Number(match?.[1]), Number(match?.[2])]
  if (match === null || index > count) {
    throw new Error(`NYMBAL_MUTATE_PART takes <i>/<n> with integers 1 ≤ i ≤ n: got "${value}"`)
  }
  const files = globSync(
    mutate.filter((glob) => !glob.startsWith('!')),
    { cwd: root, exclude: mutate.filter((g) => g.startsWith('!')).map((g) => g.slice(1)) },
  )
    .map((path) => ({ path, size: statSync(resolve(root, path)).size }))
    .sort((a, b) => b.size - a.size || (a.path < b.path ? -1 : 1))
  const parts = Array.from({ length: count }, () => ({ size: 0, files: [] as string[] }))
  for (const { path, size } of files) {
    const least = parts.reduce((a, b) => (b.size < a.size ? b : a))
    least.size += size
    least.files.push(path)
  }
  const own = parts[index - 1]!.files
  // An empty list would fall back to Stryker's own default globs, and mutate every file again.
  if (own.length === 0) throw new Error(`NYMBAL_MUTATE_PART=${value}: only ${files.length} files`)
  return own.sort()
}
