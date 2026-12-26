import { createKernel } from '../support/kernel.js'
import { createDatabase, postgresServerUrl } from '../support/postgres.js'
import { withheldSearchSuite } from '../support/suites/withheld-search.js'

// What a search says about a field its surface withholds, on Postgres, each describe on a fresh database dropped when
// its kernel closes. Refuses to load without NYMBAL_TEST_POSTGRES_URL.

const serverUrl = postgresServerUrl()

withheldSearchSuite('postgres', async (configure) => {
  const db = await createDatabase(serverUrl, 'withheld_search')
  const k = await createKernel({
    dialect: 'postgres',
    postgresUrl: db.url,
    ...(configure !== undefined && { configure }),
  })
  return {
    ...k,
    async close() {
      try {
        await k.close()
      } finally {
        await db.drop()
      }
    },
  }
})
