import { createDatabase, postgresServerUrl } from '../support/postgres.js'
import { importCopyApprovalSuite, importCopyListsSuite } from '../support/suites/import-copy.js'
import type { FreshDatabase } from '../support/suites/proposals.js'

// An import's copy on Postgres: approving it while its product's text is unchanged, and its list, whose filter must
// keep a row with no proposer. A fresh database per store. Refuses to load without NYMBAL_TEST_POSTGRES_URL.

const serverUrl = postgresServerUrl()

const fresh: FreshDatabase = async (label) => {
  const db = await createDatabase(serverUrl, `import_copy_${label}`)
  return { target: db.url, drop: () => db.drop() }
}

importCopyApprovalSuite('postgres', fresh, 15)
importCopyListsSuite('postgres', fresh, 25)
