import { createDatabase, postgresServerUrl } from '../support/postgres.js'
import { heartbeatRecordsSuite } from '../support/suites/heartbeat-records.js'

// What a heartbeat run records, on Postgres, whose failed statements carry every value they bound. Refuses to load
// without NYMBAL_TEST_POSTGRES_URL.

const serverUrl = postgresServerUrl()

heartbeatRecordsSuite('postgres', async () => {
  const db = await createDatabase(serverUrl, 'heartbeatrecords')
  return { target: db.url, drop: () => db.drop() }
})
