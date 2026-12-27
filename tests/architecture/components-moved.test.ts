// Reads: templates/**, packages/create-app/scaffold/**, packages/web-components/src/**
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// AC-6: the templates' server-rendered components live in the elements, not in the templates: every moved test id is
// rendered under `packages/web-components/src`, and the scaffold's copies of the template sources are the templates'
// own byte for byte.
// Files are what git tracks plus what it would add (untracked, not ignored), so a build output never counts.

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const SCAFFOLD = 'packages/create-app/scaffold/templates'

/** The moved test ids. A trailing `-` is a prefix id (`product-card-<slug>`); the rest are whole ids. */
const MOVED_IDS = [
  'product-card-',
  'product-price',
  'stock-badge',
  'breadcrumb',
  'product-gallery',
  'site-header',
  'site-footer',
  'category-',
  'review-list',
  'review-',
  'review-form',
  'order-summary',
  'load-more',
] as const

/** The template sources the scaffold mirrors. */
const SOURCES = {
  astro: ['templates/astro/src'],
  nextjs: ['templates/nextjs/app', 'templates/nextjs/components', 'templates/nextjs/lib'],
} as const

/** Every file git tracks or would add under `dir`, relative to the repo root. */
function filesUnder(dir: string): string[] {
  const out = execFileSync(
    'git',
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', dir],
    { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  )
  return [...new Set(out.split('\0').filter((path) => path !== ''))].filter((path) =>
    existsSync(join(ROOT, path)),
  )
}

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * The id used as a test id: in a `data-testid` attribute or selector (`data-testid="site-footer"`,
 * `data-testid={\`category-${slug}\`}`, `[data-testid="breadcrumb"]`), a `dataset.testid` or a `getByTestId(...)`. A
 * class of the same name (`.breadcrumb`, `class="site-header"`) is not a test id.
 */
function testIdPattern(id: string): RegExp {
  const tail = id.endsWith('-') ? '' : '(?![\\w-])'
  return new RegExp(`testid["'\\]]?\\s*(?:=|:|,|\\()\\s*\\{?\\s*["'\`]${escape(id)}${tail}`, 'i')
}

describe('AC-6: the components left the templates for the elements', () => {
  it('AC-6: the scaffold’s copies of the template sources are exactly the templates’, byte for byte', () => {
    for (const template of ['astro', 'nextjs'] as const) {
      for (const dir of SOURCES[template]) {
        const copy = `${SCAFFOLD}/${dir.slice('templates/'.length)}`
        const own = filesUnder(dir).map((path) => path.slice(dir.length))
        const copied = filesUnder(copy).map((path) => path.slice(copy.length))
        expect(own.length, `${dir} has files`).toBeGreaterThan(0)
        expect([...copied].sort(), `${copy}: the same files as ${dir}`).toEqual([...own].sort())
        const differ = own.filter(
          (rel) =>
            existsSync(join(ROOT, copy + rel)) &&
            !readFileSync(join(ROOT, copy + rel)).equals(readFileSync(join(ROOT, dir + rel))),
        )
        expect(differ, `${copy}: files that differ from ${dir}`).toEqual([])
      }
    }
  })

  it('AC-6: every moved test id is rendered under packages/web-components/src', () => {
    const elementSources = filesUnder('packages/web-components/src').filter(
      (path) => /\.ts$/.test(path) && !/\.test\.ts$/.test(path) && !path.includes('/testing/'),
    )
    expect(elementSources.length).toBeGreaterThan(10)
    // The matcher sees a test id and not a class, nor a longer id that merely starts with a whole one.
    expect(testIdPattern('breadcrumb').test('<nav class="breadcrumb">')).toBe(false)
    expect(testIdPattern('breadcrumb').test('<nav data-testid="breadcrumb">')).toBe(true)
    expect(testIdPattern('review-form').test('data-testid="review-form-message"')).toBe(false)
    expect(testIdPattern('category-').test('data-testid={`category-${cat.slug}`}')).toBe(true)

    const uses = (files: string[], id: string): string[] =>
      files.filter((path) => testIdPattern(id).test(readFileSync(join(ROOT, path), 'utf8')))
    const missing = MOVED_IDS.filter((id) => uses(elementSources, id).length === 0)
    expect(missing, 'moved test ids no element source renders').toEqual([])
  })
})
