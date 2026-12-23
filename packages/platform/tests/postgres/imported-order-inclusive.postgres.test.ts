import { afterAll } from 'vitest'
import { createKernel } from '../support/kernel.js'
import { createDatabase, postgresServerUrl, type TestDatabase } from '../support/postgres.js'
import { importedOrderInclusiveSuite } from '../support/suites/imported-order-inclusive.js'

// AC-3 on Postgres, in a fresh database for this file. Refuses to load without NYMBAL_TEST_POSTGRES_URL.

const serverUrl = postgresServerUrl()
let db: TestDatabase | undefined

afterAll(async () => {
  await db?.drop()
})

importedOrderInclusiveSuite(
  'postgres',
  async () => {
    db = await createDatabase(serverUrl, 'imported_order_inclusive')
    return createKernel({ dialect: 'postgres', postgresUrl: db.url })
  },
  { runs: 6 },
)
