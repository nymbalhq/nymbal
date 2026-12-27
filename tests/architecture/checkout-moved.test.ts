// Reads: templates/**, packages/create-app/scaffold/**
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// AC-7: the checkout pages in the scaffold `create-nymbal-app` copies are the templates' own, byte for byte.

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const SCAFFOLD = 'packages/create-app/scaffold/templates'

/** The checkout pages each template keeps, as paths under the template. */
const PAGES: Record<'astro' | 'nextjs', string> = {
  astro: 'src/pages/checkout.astro',
  nextjs: 'app/(shopper)/checkout',
}

/** Every file under a path (a file is itself), relative to that path. */
function walk(path: string): string[] {
  if (!statSync(path).isDirectory()) return ['']
  return readdirSync(path, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(path, join(entry.parentPath, entry.name)))
}

describe('AC-7: the scaffold has the templates’ checkout', () => {
  it('AC-7: the scaffold’s checkout pages are the templates’ byte for byte', () => {
    for (const template of ['astro', 'nextjs'] as const) {
      const page = join(ROOT, 'templates', template, PAGES[template])
      const copy = join(ROOT, SCAFFOLD, template, PAGES[template])
      expect(existsSync(copy), `${SCAFFOLD}/${template}/${PAGES[template]}`).toBe(true)
      const files = walk(page)
      expect(walk(copy).sort(), `${template}: the scaffold's checkout files`).toEqual(
        [...files].sort(),
      )
      for (const file of files) {
        expect(readFileSync(join(copy, file)), `${template}: ${PAGES[template]}/${file}`).toEqual(
          readFileSync(join(page, file)),
        )
      }
    }
  })
})
