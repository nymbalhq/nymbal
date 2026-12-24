import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { heartbeatPendingSuite } from '../support/suites/heartbeat-pending.js'

// Which pending orders a heartbeat run asks the provider about, on SQLite.
heartbeatPendingSuite('sqlite', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'heartbeat-pending-'))
  return {
    target: join(dir, 'store.sqlite'),
    drop: async () => rmSync(dir, { recursive: true, force: true }),
  }
})
