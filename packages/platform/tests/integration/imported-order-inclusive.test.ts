import { createKernel } from '../support/kernel.js'
import { importedOrderInclusiveSuite } from '../support/suites/imported-order-inclusive.js'

// AC-3 on SQLite.

importedOrderInclusiveSuite('sqlite', () => createKernel({ dialect: 'sqlite' }), { runs: 6 })
