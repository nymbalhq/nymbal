import { afterAll } from 'vitest'
import { createKernel } from '../support/kernel.js'
import { createDatabase, postgresServerUrl, type TestDatabase } from '../support/postgres.js'
import { heartbeatReportSuite } from '../support/suites/heartbeat-report.js'

// The heartbeat report on Postgres, each kernel on a fresh database of its own. Refuses to load without
// NYMBAL_TEST_POSTGRES_URL.

const serverUrl = postgresServerUrl()
const databases: TestDatabase[] = []

afterAll(async () => {
  for (const db of databases.splice(0)) await db.drop()
})

heartbeatReportSuite('postgres', {
  open: async (options) => {
    const db = await createDatabase(serverUrl, 'heartbeat_report')
    databases.push(db)
    return createKernel({ dialect: 'postgres', postgresUrl: db.url, ...options })
  },
  propertyRuns: 8,
})
