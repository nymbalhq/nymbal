import { afterAll } from 'vitest'
import { createKernel } from '../support/kernel.js'
import { createDatabase, postgresServerUrl, type TestDatabase } from '../support/postgres.js'
import { reviewsPairUniqueSuite } from '../support/suites/reviews-pair-unique.js'

// One review per customer and product, held by the reviews table, on Postgres: a database for the kernel and a fresh
// one per migration test. Refuses to load without NYMBAL_TEST_POSTGRES_URL.

const serverUrl = postgresServerUrl()
let db: TestDatabase | undefined

afterAll(async () => {
  await db?.drop()
})

reviewsPairUniqueSuite('postgres', {
  async start() {
    db = await createDatabase(serverUrl, 'reviews_pair_unique')
    return createKernel({ dialect: 'postgres', postgresUrl: db.url })
  },
  async fresh() {
    const fresh = await createDatabase(serverUrl, 'reviews_pair_migrate')
    return { target: fresh.url, drop: () => fresh.drop() }
  },
  propertyRuns: 20,
})
