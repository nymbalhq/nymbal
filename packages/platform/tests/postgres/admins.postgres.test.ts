import { afterAll } from 'vitest'
import { createKernel } from '../support/kernel.js'
import { createDatabase, postgresServerUrl, type TestDatabase } from '../support/postgres.js'
import { adminsSuite } from '../support/suites/admins.js'

// The store's admins on Postgres, each kernel on a fresh database of its own. Refuses to load without
// NYMBAL_TEST_POSTGRES_URL.

const serverUrl = postgresServerUrl()
const databases: TestDatabase[] = []

afterAll(async () => {
  for (const db of databases.splice(0)) await db.drop()
}, 60_000)

adminsSuite('postgres', {
  open: async (opts) => {
    const db = await createDatabase(serverUrl, 'admins')
    databases.push(db)
    return createKernel({ dialect: 'postgres', postgresUrl: db.url, ...opts })
  },
  propertyRuns: 6,
})
