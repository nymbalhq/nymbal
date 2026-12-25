import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { formatReport } from '../src/report.js'
import { freshState, loadState } from '../src/state.js'
import type { ImportReport } from '../src/types.js'

// The migration report a merchant reads after an import: what could not be carried over exactly is listed under its
// own heading, after the errors, one line per warning; both are grouped by phase, each group headed by its count.

type Warning = { phase: string; id?: string; message: string }

const text = fc
  .array(fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz0123456789 .,:'.split('')), {
    minLength: 3,
    maxLength: 40,
  })
  .map((chars) => `w ${chars.join('')}`)

const warning: fc.Arbitrary<Warning> = fc.record(
  {
    phase: fc.constantFrom('products', 'settings'),
    id: fc.integer({ min: 1, max: 9999 }).map(String),
    message: text,
  },
  { requiredKeys: ['phase', 'message'] },
)

function report(warnings: Warning[], errors: ImportReport['errors'] = []): ImportReport {
  return {
    imported: { categories: 1, products: 2, customers: 0, orders: 0, reviews: 0 },
    enriched: { proposed: 0, skipped: 0, noSource: 0, withheld: 0, failed: 0 },
    copyWaiting: 0,
    errors,
    warnings,
    updated: { products: 0 },
    changedNotUpdated: { orders: 0 },
    eventsEmitted: 3,
    durationMs: 1000,
  }
}

/** The lines under `heading`, up to the next heading of its level. */
function section(markdown: string, heading: string): string[] {
  const lines = markdown.split('\n')
  const start = lines.indexOf(heading)
  if (start < 0) return []
  const end = lines.findIndex((l, i) => i > start && l.startsWith('## '))
  return lines.slice(start + 1, end < 0 ? lines.length : end).filter((l) => l.trim() !== '')
}

/** The item lines of a section, without its phase headings. */
const items = (lines: string[]): string[] => lines.filter((l) => l.startsWith('- '))

/** Each `### <Phase> (<n>)` heading of a section, with the item lines under it. */
function groups(lines: string[]): Array<{ phase: string; count: number; items: string[] }> {
  const out: Array<{ phase: string; count: number; items: string[] }> = []
  for (const line of lines) {
    const heading = /^### (.+) \((\d+)\)$/.exec(line)
    if (heading)
      out.push({ phase: heading[1]!.toLowerCase(), count: Number(heading[2]), items: [] })
    else if (line.startsWith('- ')) out.at(-1)?.items.push(line)
  }
  return out
}

/** The items stably ordered by the first appearance of their phase. */
function byFirstPhase<T extends { phase: string }>(list: T[]): T[] {
  const order = [...new Set(list.map((w) => w.phase))]
  return order.flatMap((phase) => list.filter((w) => w.phase === phase))
}

describe('formatReport warnings', () => {
  it('AC-9: property: "## Review before launch" holds one line per warning, each carrying its message, in order within its phase', () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(warning, {
          minLength: 1,
          maxLength: 12,
          selector: (w) => `${w.phase}\u0000${w.id ?? ''}\u0000${w.message}`,
        }),
        (warnings) => {
          const lines = items(
            section(formatReport(report(warnings), 'Shop'), '## Review before launch'),
          )
          expect(lines.length).toBe(warnings.length)
          byFirstPhase(warnings).forEach((w, i) => {
            const carried = [w.message, ...(w.id === undefined ? [] : [w.id])]
            expect(
              carried.filter((part) => !lines[i]!.includes(part)),
              `line ${i}: ${lines[i]}`,
            ).toEqual([])
          })
        },
      ),
      { numRuns: 200 },
    )
  })

  it('AC-9: the review section comes after the errors', () => {
    const markdown = formatReport(
      report(
        [{ phase: 'products', id: '24', message: 'Grouped product imported as a draft' }],
        [{ phase: 'products', id: '30', error: 'variations could not be read' }],
      ),
      'Shop',
    )
    const lines = markdown.split('\n')
    const errors = lines.indexOf('## Errors Requiring Review')
    const review = lines.indexOf('## Review before launch')
    expect(errors).toBeGreaterThanOrEqual(0)
    expect(review).toBeGreaterThan(errors)
  })
})

describe('the report groups by phase', () => {
  const phase = fc.constantFrom(
    'categories',
    'products',
    'customers',
    'orders',
    'media',
    'settings',
  )
  const item = fc.record({
    phase,
    id: fc.integer({ min: 1, max: 9999 }).map(String),
    message: text,
  })

  it('AC-2: property: under each of the errors and the review headings, every phase present has one heading whose count is its number of items, and exactly those items are listed under it', () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(item, {
          maxLength: 15,
          selector: (w) => `${w.phase}\u0000${w.id}\u0000${w.message}`,
        }),
        fc.uniqueArray(item, {
          maxLength: 15,
          selector: (w) => `${w.phase}\u0000${w.id}\u0000${w.message}`,
        }),
        (warnings, errorItems) => {
          const errors = errorItems.map(({ message, ...rest }) => ({ ...rest, error: message }))
          const markdown = formatReport(report(warnings, errors), 'Shop')
          for (const [heading, listed] of [
            ['## Review before launch', warnings],
            ['## Errors Requiring Review', errorItems],
          ] as const) {
            const found = groups(section(markdown, heading))
            const phases = [...new Set(listed.map((w) => w.phase))]
            expect(
              found.map((g) => g.phase),
              heading,
            ).toEqual(phases)
            for (const g of found) {
              const own = listed.filter((w) => w.phase === g.phase)
              expect(g.count, `${heading} ${g.phase}`).toBe(own.length)
              expect(g.items.length, `${heading} ${g.phase}`).toBe(g.count)
              own.forEach((w, i) => {
                expect(g.items[i], `${heading} ${g.phase}`).toContain(w.message)
                expect(g.items[i], `${heading} ${g.phase}`).toContain(w.id)
              })
            }
          }
        },
      ),
      { numRuns: 200 },
    )
  })
})

describe('formatReport enrichment counts', () => {
  const LINES = {
    proposed: /^- (?!Products skipped).*\bproposed\b.*: \**(\d+)\**$/i,
    skipped: /^- Products skipped \(50 words or more, or .*AI copy.*\): (\d+)$/,
    noSource:
      /^- Products with nothing to write from \(no description, options or visible attributes\): (\d+)$/,
    withheld: /^- AI copy withheld, imported text kept: (\d+)$/,
    failed: /^- Enrichment failures: (\d+)$/,
  } as const
  type Count = keyof typeof LINES

  it('AC-9: property: the five enrichment counts are printed each on a line of its own, each line carrying its own count; the skipped line names both its causes and no line calls a product holding AI copy "content sufficient"', () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.integer({ min: 0, max: 9999 }), { minLength: 5, maxLength: 5 }),
        ([proposed, skipped, noSource, withheld, failed]) => {
          const counts = { proposed, skipped, noSource, withheld, failed } as Record<Count, number>
          const base = report([])
          const markdown = formatReport(
            { ...base, enriched: { ...base.enriched, ...counts } },
            'Shop',
          )
          const lines = section(markdown, '## AI Enrichment')
          const printed = Object.fromEntries(
            (Object.keys(LINES) as Count[]).map((key) => [
              key,
              lines.flatMap((l) => {
                const m = LINES[key].exec(l)
                return m === null ? [] : [Number(m[1])]
              }),
            ]),
          )
          expect(printed).toEqual(
            Object.fromEntries(Object.entries(counts).map(([k, n]) => [k, [n]])),
          )
          expect(markdown.split('\n').filter((l) => /sufficient/i.test(l))).toEqual([])
        },
      ),
      { numRuns: 100 },
    )
  })

  it("AC-8: property: whatever this run proposed, the report gives the number of products whose AI copy waits in the admin's Inbox and says the shop shows the imported text until then; with none waiting it says neither", () => {
    fc.assert(
      fc.property(
        fc.oneof(fc.constant(0), fc.integer({ min: 1, max: 9999 })),
        fc.integer({ min: 0, max: 9999 }),
        (copyWaiting, proposed) => {
          const base = report([])
          const markdown = formatReport(
            { ...base, enriched: { ...base.enriched, proposed }, copyWaiting },
            'Shop',
          )
          const counts = [
            ...markdown.matchAll(
              /\**(\d+)\** products? waiting for approval in the admin's Inbox/g,
            ),
          ].map((m) => Number(m[1]))
          expect(counts).toEqual(copyWaiting > 0 ? [copyWaiting] : [])
          expect(/until then the shop shows the imported text/i.test(markdown)).toBe(
            copyWaiting > 0,
          )
        },
      ),
      {
        numRuns: 100,
        examples: [
          [0, 0],
          [1, 1],
          [812, 0],
        ],
      },
    )
  })
})

describe('loadState warnings', () => {
  it('AC-9: a state file saved before warnings existed loads with no warnings', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'nymbal-state-warnings-'))
    try {
      const path = join(dir, '.nymbal-migration.json')
      const { warnings: _dropped, ...older } = freshState() as ReturnType<typeof freshState> & {
        warnings?: unknown
      }
      await writeFile(path, JSON.stringify(older), 'utf8')
      const loaded = await loadState(path)
      expect(loaded!.warnings).toEqual([])
      expect(loaded!.importedIds).toEqual(older.importedIds)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
