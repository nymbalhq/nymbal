import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createKernel } from '../support/kernel.js'
import { reviewsPairUniqueSuite } from '../support/suites/reviews-pair-unique.js'

// One review per customer and product, held by the reviews table, on SQLite files.

reviewsPairUniqueSuite('sqlite', {
  start: () => createKernel({ dialect: 'sqlite' }),
  async fresh() {
    const dir = mkdtempSync(join(tmpdir(), 'reviews-pair-'))
    return {
      target: join(dir, 'store.sqlite'),
      async drop() {
        rmSync(dir, { recursive: true, force: true })
      },
    }
  },
  propertyRuns: 30,
})
