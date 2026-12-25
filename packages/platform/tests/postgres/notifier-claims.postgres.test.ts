import { createDatabase, postgresServerUrl } from '../support/postgres.js'
import { notifierClaimsSuite } from '../support/suites/notifier-claims.js'

// Who may send a notification, on Postgres, where several processes hold real concurrent transactions. Refuses to load
// without NYMBAL_TEST_POSTGRES_URL.

const serverUrl = postgresServerUrl()

notifierClaimsSuite('postgres', async () => {
  const db = await createDatabase(serverUrl, 'notifyclaims')
  return { target: db.url, drop: () => db.drop() }
})
