import fc from 'fast-check'
import type { HeartbeatRun } from '@nymbalhq/types'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { openHeartbeatRecorder } from '../../src/heartbeat-recorder.js'
import { createKernel, type Kernel } from '../support/kernel.js'
import {
  DATA_DAY,
  NOW,
  daysBack,
  insightRows,
  noonOf,
  resetNight,
  runTwice,
  shippedJob,
} from '../support/night-shift.js'
import {
  fault,
  notificationRows,
  openBench,
  pushChannel,
  RECOVERED,
  type Answer,
  type Bench,
} from '../support/notifications.js'
import { openRaw, writeRaw, type RawReader } from '../support/raw.js'
import { clockAt } from '../support/replica.js'

// The morning brief says when the store's own watch found something: a heartbeat run that was not ok on the data day,
// or a notification that reached nobody it could still reach that day. The runs are written as the cron run writes
// them, through its recorder on the store's database, and the notifications by a notifier on the day's clock.

const health = [shippedJob('operator-health')]
const FAILED = 'heartbeat.failed'
const UNDELIVERED = 'notifications.failed'

let k: Kernel
let raw: RawReader
let bench: Bench

beforeAll(async () => {
  k = await createKernel({ dialect: 'sqlite' })
  raw = openRaw(k.dialect, k.target)
  bench = await openBench({ dialect: 'sqlite', target: k.target })
}, 60_000)

afterAll(async () => {
  await bench?.close()
  await raw?.close()
  await k?.close()
})

async function emptied(): Promise<void> {
  await resetNight(k)
  await writeRaw(k, 'DELETE FROM heartbeat_runs')
  await writeRaw(k, 'DELETE FROM notifications')
}

const runAt = (
  at: Date,
  check: HeartbeatRun['check'],
  status: HeartbeatRun['status'],
): HeartbeatRun => ({
  check,
  status,
  detail: status === 'ok' ? 'order NYM-1 placed and cancelled' : 'GET /health answered 503',
  startedAt: at.toISOString(),
  durationMs: 12,
})

/** Records `runs` as a cron run would. */
async function record(runs: HeartbeatRun[]): Promise<void> {
  const recorder = await openHeartbeatRecorder(k.config, {
    sqlitePath: k.target,
    env: {},
    logger: k.logger,
  })
  try {
    if (recorder.mode !== 'store') throw new Error(`not recording: ${recorder.why}`)
    for (const run of runs) await recorder.recordRun(run)
  } finally {
    await recorder.close()
  }
}

/** The night of the data day, run twice as a restart would, and the insights it left about the heartbeat and pushes. */
async function brief() {
  await runTwice(k, NOW, health)
  return (await insightRows(raw, 'operator-health')).filter((row) =>
    [FAILED, UNDELIVERED].includes(row.subject),
  )
}

const named = (checks: unknown) => String(checks).split(/,\s*/).sort()

describe('AC-16: the morning brief names a heartbeat that failed and a notification nobody got', () => {
  it('AC-16: for any runs, one insight counts the data day’s runs that were not ok and names their checks, and a day of ok runs has none', async () => {
    const instants = {
      noon: noonOf(DATA_DAY),
      // 23:30 UTC the evening before is 00:30 of the data day in the store's zone (BST).
      firstHour: new Date(`${daysBack(1)}T23:30:00.000Z`),
      dayBefore: noonOf(daysBack(1)),
      runDay: new Date(`${DATA_DAY}T23:30:00.000Z`),
    }
    const onDataDay = new Set(['noon', 'firstHour'])
    const arbRun = fc.record({
      when: fc.constantFrom(...(Object.keys(instants) as Array<keyof typeof instants>)),
      check: fc.constantFrom<HeartbeatRun['check']>('store', 'card'),
      status: fc.constantFrom<HeartbeatRun['status']>(
        'ok',
        'ok',
        'failed',
        'unrecognised',
        'provider_unreachable',
      ),
    })
    await fc.assert(
      fc.asyncProperty(fc.array(arbRun, { maxLength: 8 }), async (runs) => {
        await emptied()
        await record(runs.map((r) => runAt(instants[r.when], r.check, r.status)))

        const rows = await brief()

        const bad = runs.filter((r) => onDataDay.has(r.when) && r.status !== 'ok')
        const checks = [...new Set(bad.map((r) => r.check))].sort()
        expect(
          rows.map((r) => [r.subject, r.severity, r.facts['runs'], named(r.facts['checks'])]),
        ).toEqual(bad.length === 0 ? [] : [[FAILED, 'warning', bad.length, checks]])
      }),
      { numRuns: 25 },
    )
  }, 120_000)

  it('AC-16: one notification that ended failed on the data day makes one insight counting it; one that failed another day, and a day of delivered and superseded ones, make none', async () => {
    const answered = async (at: Date, key: string, answers: Answer[]) => {
      const push = pushChannel()
      push.answer = () => answers[push.received.length - 1]!
      const notifier = bench.notifier({ push, clock: clockAt(at) })
      await notifier.raise(fault(key))
      if (answers.length > 1) await notifier.resolve(key, RECOVERED)
    }

    await emptied()
    // A firing delivered with its recovery, one superseded before it was delivered, and a failure the day before.
    await answered(noonOf(DATA_DAY), 'heard', ['take', 'take'])
    await answered(noonOf(DATA_DAY), 'overtaken', ['fail', 'take'])
    await answered(noonOf(daysBack(2)), 'older', ['refuse'])
    const statuses = (await notificationRows(raw)).map((r) => r.status).sort()
    const quiet = await brief()

    await emptied()
    await answered(noonOf(DATA_DAY), 'unheard', ['refuse'])
    const loud = await brief()

    expect(statuses).toEqual(['delivered', 'delivered', 'delivered', 'failed', 'superseded'])
    expect(quiet).toEqual([])
    expect(loud.map((r) => [r.subject, r.severity, r.facts['notifications']])).toEqual([
      [UNDELIVERED, 'warning', 1],
    ])
  }, 60_000)
})
