import { createKernel } from '../support/kernel.js'
import { withheldSearchSuite } from '../support/suites/withheld-search.js'

// What a search says about a field its surface withholds, on SQLite, each describe on a kernel of its own.

withheldSearchSuite('sqlite', (configure) =>
  createKernel({ dialect: 'sqlite', ...(configure !== undefined && { configure }) }),
)
