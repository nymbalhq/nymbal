import { createKernel } from '../support/kernel.js'
import { heartbeatReportSuite } from '../support/suites/heartbeat-report.js'

// The heartbeat report on SQLite.

heartbeatReportSuite('sqlite', {
  open: (options) => createKernel({ dialect: 'sqlite', ...options }),
  propertyRuns: 20,
})
