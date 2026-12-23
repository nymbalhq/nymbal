import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { NotificationSeverity } from '@nymbalhq/types'
import type { DeliveryReport } from '../../src/notifications/notifier.js'
import {
  ANSWERS,
  fault,
  notificationRows,
  onlyRow,
  openBench,
  pushChannel,
  RECOVERED,
  START,
  type Answer,
  type Bench,
  type NotificationRow,
} from '../support/notifications.js'
import { clockAt, type Clock } from '../support/replica.js'

// What happens to a notification that was not delivered at once, on a clock the test moves: it is tried again at
// growing waits and at most six times, a refusal for good is not tried again, one the key has moved on from is dropped
// unsent, and every one of them settles. A settled row never changes and is never sent again.

const SECOND = 1000
const MAX_ATTEMPTS = 6
/** The wait after attempt n, in ms: 4, 16, 64, 256 and 1024 seconds. */
const waitAfter = (attempt: number) => 4 ** attempt * SECOND
/** Past every wait and every lease. */
const LONG = 2 * 1024 * SECOND

let bench: Bench
beforeAll(async () => {
  bench = await openBench()
}, 60_000)
afterAll(async () => {
  // Nothing due is left for another case: each case's notifier would send it to its own channel.
  await bench?.close()
})

/** A channel answering from `answers` in turn (the last one for ever), with the clock's time at each send. */
function scripted(clock: Clock, answers: readonly Answer[]) {
  const push = pushChannel()
  const sends: Array<{ id: string; state: string; at: number }> = []
  push.answer = ({ notification }) => {
    sends.push({
      id: notification.id,
      state: notification.state,
      at: clock.now().getTime(),
    })
    return answers[Math.min(sends.length, answers.length) - 1]!
  }
  return { sends, notifier: bench.notifier({ push, clock }) }
}

describe('AC-7: a notification not delivered at once', () => {
  // Kills: a blip that loses the alert, or a retry sent as a new notification the receiver cannot recognise.
  it('AC-7: a 503 then a 200 delivers one notification under one id in two attempts, the second not before its time', async () => {
    const clock = clockAt(START)
    const { sends, notifier } = scripted(clock, ['fail', 'take'])

    const raised = await notifier.raise(fault('blip'))
    const pending = await onlyRow(bench.raw, 'blip')
    const due = new Date(pending.nextAttemptAt!)

    clock.set(new Date(due.getTime() - 1))
    const early = await notifier.deliverDue()
    clock.set(due)
    const onTime = await notifier.deliverDue()
    const settled = await onlyRow(bench.raw, 'blip')

    expect(raised).toMatchObject({ status: 'pending', attempts: 1 })
    expect(due.getTime() - START.getTime()).toBe(waitAfter(1))
    expect(early).toEqual([])
    expect(onTime).toEqual([
      expect.objectContaining({ id: raised!.id, status: 'delivered', attempts: 2 }),
    ])
    expect(sends.map((s) => s.id)).toEqual([raised!.id, raised!.id])
    expect(sends.map((s) => s.at)).toEqual([START.getTime(), due.getTime()])
    expect(settled).toMatchObject({ status: 'delivered', attempts: 2 })
    expect(settled.deliveredAt).toBe(due.toISOString())
  })

  it('AC-7: a refusal for good is one attempt and failed, and is never sent again', async () => {
    const clock = clockAt(START)
    const { sends, notifier } = scripted(clock, ['refuse', 'take'])

    const raised = await notifier.raise(fault('refused'))
    const before = await onlyRow(bench.raw, 'refused')
    clock.advance(LONG)
    const later = await notifier.deliverDue()

    expect(raised).toMatchObject({ status: 'failed', attempts: 1 })
    expect(before).toMatchObject({ status: 'failed', attempts: 1, deliveredAt: null })
    expect(before.failedAt).toBe(START.toISOString())
    expect(before.lastError).toContain('400')
    expect(later).toEqual([])
    expect(sends).toHaveLength(before.attempts)
    expect(await onlyRow(bench.raw, 'refused')).toEqual(before)
  })

  // Kills: a dead receiver called for ever, or called again at once.
  it('AC-7: a receiver that always answers 503 is called six times, attempt n + 1 due 4^n seconds after attempt n and not a millisecond before, and then the notification is failed', async () => {
    const clock = clockAt(START)
    const { sends, notifier } = scripted(clock, ['fail'])

    await notifier.raise(fault('dead'))
    for (let attempt = 1; attempt < MAX_ATTEMPTS; attempt += 1) {
      const at = clock.now().getTime()
      clock.set(new Date(at + waitAfter(attempt) - 1))
      expect(await notifier.deliverDue(), `before attempt ${attempt + 1}`).toEqual([])
      clock.set(new Date(at + waitAfter(attempt)))
      const [report] = await notifier.deliverDue()
      expect(report?.attempts).toBe(attempt + 1)
    }
    const settled = await onlyRow(bench.raw, 'dead')
    clock.advance(LONG)
    const after = await notifier.deliverDue()

    expect(sends.slice(1).map((s, i) => s.at - sends[i]!.at)).toEqual(
      [1, 2, 3, 4, 5].map(waitAfter),
    )
    expect(new Set(sends.map((s) => s.id)).size).toBe(1)
    expect(settled).toMatchObject({
      status: 'failed',
      attempts: MAX_ATTEMPTS,
      deliveredAt: null,
      failedAt: new Date(sends.at(-1)!.at).toISOString(),
    })
    expect(after).toEqual([])
    expect(sends).toHaveLength(MAX_ATTEMPTS)
  })

  // Kills: the receiver's last word on a recovered store being `firing`.
  it('AC-7: a pending firing whose key is then resolved is superseded and never sent again, and the resolved is what goes out', async () => {
    const clock = clockAt(START)
    const { sends, notifier } = scripted(clock, ['fail', 'fail', 'take'])

    const firing = await notifier.raise(fault('recovered'))
    const resolved = await notifier.resolve('recovered', RECOVERED)
    clock.advance(LONG)
    const delivered = await notifier.deliverDue()
    clock.advance(LONG)
    const after = await notifier.deliverDue()
    const rows = await notificationRows(bench.raw, 'recovered')

    expect(delivered.map((r: DeliveryReport) => [r.id, r.status])).toEqual([
      [resolved!.id, 'delivered'],
    ])
    expect(after).toEqual([])
    expect(sends.map((s) => s.id)).toEqual([firing!.id, resolved!.id, resolved!.id])
    expect(sends.at(-1)!.state).toBe('resolved')
    expect(rows.map((r) => [r.state, r.status, r.attempts])).toEqual([
      ['firing', 'superseded', 1],
      ['resolved', 'delivered', 2],
    ])
  })
})

type Act =
  | { kind: 'raise'; key: string; severity: NotificationSeverity }
  | { kind: 'resolve'; key: string }
  | { kind: 'deliverDue' }
  | { kind: 'wait'; seconds: number }

const arbKey = fc.constantFrom('a', 'b')
const arbAct: fc.Arbitrary<Act> = fc.oneof(
  fc.record({
    kind: fc.constant('raise' as const),
    key: arbKey,
    severity: fc.constantFrom<NotificationSeverity>('info', 'warning', 'critical'),
  }),
  fc.record({ kind: fc.constant('resolve' as const), key: arbKey }),
  fc.record({ kind: fc.constant('deliverDue' as const) }),
  fc.record({
    kind: fc.constant('wait' as const),
    seconds: fc.constantFrom(1, 4, 16, 30, 64, 256, 1024),
  }),
)

describe('AC-7: every notification settles once', () => {
  // Kills: a settled row reopened, sent again or rewritten; a row sent more than six times; one that never settles.
  it('AC-7: under any mix of calls, waits and answers a settled row is never sent or changed, no row is sent more than six times, and deliverDue called often enough settles them all', async () => {
    let run = 0
    await fc.assert(
      fc.asyncProperty(
        fc.array(arbAct, { minLength: 1, maxLength: 25 }),
        fc.array(fc.constantFrom(...ANSWERS), { minLength: 1, maxLength: 12 }),
        async (acts, answers) => {
          run += 1
          const prefix = `mix${run}.`
          const clock = clockAt(START)
          const { sends, notifier } = scripted(clock, answers)
          const settled = new Map<string, { row: NotificationRow; sends: number }>()
          const sendsOf = (id: string) => sends.filter((s) => s.id === id).length

          const check = async () => {
            const rows = await notificationRows(bench.raw, prefix)
            for (const row of rows) {
              const sent = sendsOf(row.id)
              const before = settled.get(row.id) ?? { row, sends: sent }
              expect({ row, sends: sent }).toEqual(before)
              if (row.status !== 'pending') settled.set(row.id, before)
              expect(sent).toBe(row.attempts)
              expect(row.attempts).toBeLessThanOrEqual(MAX_ATTEMPTS)
            }
            return rows
          }

          for (const act of acts) {
            if (act.kind === 'raise') {
              await notifier.raise(fault(`${prefix}${act.key}`, { severity: act.severity }))
            } else if (act.kind === 'resolve') {
              await notifier.resolve(`${prefix}${act.key}`, RECOVERED)
            } else if (act.kind === 'deliverDue') await notifier.deliverDue()
            else clock.advance(act.seconds * SECOND)
            await check()
          }
          for (let round = 0; round < MAX_ATTEMPTS; round += 1) {
            clock.advance(LONG)
            await notifier.deliverDue()
            await check()
          }
          const rows = await check()
          expect(rows.filter((r) => r.status === 'pending')).toEqual([])
          expect(settled.size).toBe(rows.length)
        },
      ),
      { numRuns: 60 },
    )
  }, 120_000)
})
