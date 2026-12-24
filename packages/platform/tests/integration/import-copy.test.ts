import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  importCopyApprovalSuite,
  importCopyGuardsSuite,
  importCopyListsSuite,
} from '../support/suites/import-copy.js'
import type { FreshDatabase } from '../support/suites/proposals.js'

// An import's copy on SQLite files: approving it while its product's text is unchanged, its list, and who may use it.

const fresh: FreshDatabase = async (label) => {
  const dir = mkdtempSync(join(tmpdir(), `import-copy-${label}-`))
  return {
    target: join(dir, 'store.sqlite'),
    async drop() {
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

importCopyApprovalSuite('sqlite', fresh, 40)
importCopyListsSuite('sqlite', fresh, 60)
importCopyGuardsSuite(fresh)
