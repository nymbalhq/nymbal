import { createDatabase, postgresServerUrl } from '../support/postgres.js'
import { heartbeatPendingSuite } from '../support/suites/heartbeat-pending.js'

// Which pending orders a heartbeat run asks the provider about, on Postgres, whose timestamps are its own type.
// Refuses to load without NYMBAL_TEST_POSTGRES_URL.

const serverUrl = postgresServerUrl()

heartbeatPendingSuite('postgres', async () => {
  const db = await createDatabase(serverUrl, 'heartbeatpending')
  return { target: db.url, drop: () => db.drop() }
})
