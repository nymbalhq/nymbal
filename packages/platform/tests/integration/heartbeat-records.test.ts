import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { heartbeatRecordsSuite } from '../support/suites/heartbeat-records.js'

// What a heartbeat run records, on SQLite: a file of its own per case.
heartbeatRecordsSuite('sqlite', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'heartbeat-records-'))
  return {
    target: join(dir, 'store.sqlite'),
    drop: async () => rmSync(dir, { recursive: true, force: true }),
  }
})
