import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { renderEmailTemplate, type NotificationSeverity } from '@nymbalhq/types'
import type { Notifier } from '../../src/notifications/notifier.js'
import {
  ANSWERS,
  fault,
  mailChannel,
  notificationRows,
  openBench,
  pushChannel,
  RECOVERED,
  START,
  STORE_INFO,
  type Answer,
  type Bench,
} from '../support/notifications.js'
import { clockAt } from '../support/replica.js'

// What a key's state is, and so what is sent: one `firing` until it is `resolved`, unless nobody was told. The clock
// stands still, so no retry falls due and every push is a decision of `raise` or `resolve`. Two channels, the push
// provider and one address, each take, refuse or fail every send as the test says; what reaches them, what each call
// answers and what is stored are compared with a model written from the rule: a notification counts while it is pending
// or once any channel took it, and a key is what its newest counting notification says.

const SEVERITIES: readonly NotificationSeverity[] = ['info', 'warning', 'critical']
const rank = (severity: NotificationSeverity) => SEVERITIES.indexOf(severity)
const OPS = 'ops@shop.example'

let bench: Bench
beforeAll(async () => {
  bench = await openBench()
}, 60_000)
afterAll(async () => {
  await bench?.close()
})

interface Told {
  push: Answer
  mail: Answer
}

/** A notifier whose two channels answer as `told` says at the time, and the titles each was given, in order. */
function withChannels() {
  const push = pushChannel()
  const mail = mailChannel()
  const told: Told = { push: 'take', mail: 'take' }
  push.answer = () => told.push
  mail.answer = () => told.mail
  const notifier = bench.notifier({
    push,
    mail: { channel: mail, to: [OPS] },
    clock: clockAt(START),
  })
  return {
    notifier,
    told,
    pushed: () =>
      push.received.map(({ notification: n }) => ({
        key: n.key,
        state: n.state,
        severity: n.severity,
        title: n.title,
      })),
    mailed: () => mail.sent.map((m) => renderEmailTemplate(m.template, m.vars).subject),
  }
}

// ─── The model ──────────────────────────────────────────────────────────────────────────────────────────────────────

interface ModelRow {
  key: string
  state: 'firing' | 'resolved'
  severity: NotificationSeverity
  title: string
  status: 'pending' | 'delivered' | 'failed' | 'superseded'
  /** Some channel took it. */
  told: boolean
}

const statusOf = ({ push, mail }: Told): ModelRow['status'] => {
  if (push === 'fail' || mail === 'fail') return 'pending'
  return push === 'take' && mail === 'take' ? 'delivered' : 'failed'
}

type Op = Told & {
  key: string
  /** The severity raised, or null to resolve. */
  raise: NotificationSeverity | null
}

/** Applies `op` to the rows written so far; the row it writes, or null when it writes nothing. */
function model(rows: ModelRow[], op: Op, title: string): ModelRow | null {
  const counting = rows.filter((r) => r.key === op.key && (r.status === 'pending' || r.told))
  const current = counting.at(-1)
  const firing = current?.state === 'firing' ? current : undefined
  if (op.raise === null ? firing === undefined : firing && rank(firing.severity) >= rank(op.raise))
    return null
  for (const row of rows) {
    if (row.key === op.key && row.status === 'pending') row.status = 'superseded'
  }
  const row: ModelRow = {
    key: op.key,
    state: op.raise === null ? 'resolved' : 'firing',
    severity: op.raise ?? 'info',
    title,
    status: statusOf(op),
    told: op.push === 'take' || op.mail === 'take',
  }
  rows.push(row)
  return row
}

const step = (notifier: Notifier, op: Op, title: string) =>
  op.raise === null
    ? notifier.resolve(op.key, { ...RECOVERED, title })
    : notifier.raise(fault(op.key, { severity: op.raise, title }))

const arbOp = (keys: readonly string[]): fc.Arbitrary<Op> =>
  fc.record({
    key: fc.constantFrom(...keys),
    raise: fc.option(fc.constantFrom(...SEVERITIES), { nil: null, freq: 2 }),
    push: fc.constantFrom(...ANSWERS),
    mail: fc.constantFrom(...ANSWERS),
  })

describe('AC-6: what a key’s state is decides what is sent', () => {
  // Kills: an outage whose first alert failed never pushed again; a store down all night pushing every run; a recovery
  // pushed for a fault nobody was told of; a rise in severity swallowed; a partly delivered alert repeated.
  it('AC-6: for any raises and resolves over a few keys, with channels that take, refuse or fail each send, the channels get exactly what the rule gives, and a call answers null exactly when nothing was written', async () => {
    let run = 0
    await fc.assert(
      fc.asyncProperty(
        fc.array(arbOp(['store', 'card']), { minLength: 1, maxLength: 12 }),
        async (ops) => {
          run += 1
          const prefix = `state${run}.`
          const { notifier, told, pushed, mailed } = withChannels()
          const rows: ModelRow[] = []
          const written: ModelRow[] = []
          for (const [i, op] of ops.entries()) {
            const keyed = { ...op, key: `${prefix}${op.key}` }
            Object.assign(told, { push: op.push, mail: op.mail })
            const title = `step ${i}`
            const expected = model(rows, keyed, title)
            if (expected !== null) written.push(expected)

            const report = await step(notifier, keyed, title)

            expect(
              report && {
                key: report.key,
                state: report.state,
                status: report.status,
                attempts: report.attempts,
              },
              `step ${i}`,
            ).toEqual(
              expected && {
                key: expected.key,
                state: expected.state,
                status: expected.status,
                attempts: 1,
              },
            )
          }

          expect(pushed()).toEqual(
            written.map(({ key, state, severity, title }) => ({ key, state, severity, title })),
          )
          expect(mailed()).toEqual(
            written.map(
              (r) => `[${STORE_INFO.name}] ${r.state === 'resolved' ? 'Resolved: ' : ''}${r.title}`,
            ),
          )
          const stored = await notificationRows(bench.raw, prefix)
          expect(
            stored.map((r) => ({
              key: r.key,
              state: r.state,
              severity: r.severity,
              title: r.title,
              status: r.status,
              told: r.deliveredAt !== null,
            })),
          ).toEqual(rows)
        },
      ),
      { numRuns: 120 },
    )
  }, 120_000)

  /** Runs `ops` on one key and gives what the push channel got, as `firing` and `resolved`, and the answers' statuses. */
  async function told(key: string, ops: Array<Omit<Op, 'key'>>) {
    const channels = withChannels()
    const statuses: Array<string | null> = []
    for (const [i, op] of ops.entries()) {
      Object.assign(channels.told, { push: op.push, mail: op.mail })
      statuses.push((await step(channels.notifier, { ...op, key }, `step ${i}`))?.status ?? null)
    }
    return { sent: channels.pushed().map((n) => n.state), statuses }
  }
  const both = (answer: Answer): Told => ({ push: answer, mail: answer })

  it('AC-6: a firing that ended failed with nobody told is not resolved, and the next failure raises it again', async () => {
    expect(
      await told('untold', [
        { raise: 'critical', ...both('refuse') },
        { raise: null, ...both('take') },
        { raise: 'critical', ...both('take') },
        { raise: 'critical', ...both('take') },
      ]),
    ).toEqual({
      sent: ['firing', 'firing'],
      statuses: ['failed', null, 'delivered', null],
    })
  })

  it('AC-6: a firing still pending with nobody told, then resolved, gives a lone resolved, and the firing is superseded', async () => {
    const { sent, statuses } = await told('lone', [
      { raise: 'critical', ...both('fail') },
      { raise: null, ...both('take') },
      { raise: null, ...both('take') },
    ])
    const rows = await notificationRows(bench.raw, 'lone')

    expect({ sent, statuses }).toEqual({
      sent: ['firing', 'resolved'],
      statuses: ['pending', 'delivered', null],
    })
    expect(rows.map((r) => [r.state, r.status, r.deliveredAt !== null])).toEqual([
      ['firing', 'superseded', false],
      ['resolved', 'delivered', true],
    ])
  })

  it('AC-6: a firing the address took and the push refused has been told, so it is not repeated, and its recovery is sent', async () => {
    expect(
      await told('partly', [
        { raise: 'critical', push: 'refuse', mail: 'take' },
        { raise: 'critical', ...both('take') },
        { raise: null, ...both('take') },
      ]),
    ).toEqual({
      sent: ['firing', 'resolved'],
      statuses: ['failed', null, 'delivered'],
    })
  })

  it('AC-6: a firing an address took still says the key is firing once a rise nobody took has superseded it: it is not repeated, and its recovery is sent', async () => {
    expect(
      await told('overtaken', [
        { raise: 'warning', push: 'fail', mail: 'take' },
        { raise: 'critical', ...both('refuse') },
        { raise: 'warning', ...both('take') },
        { raise: null, ...both('take') },
      ]),
    ).toEqual({
      sent: ['firing', 'firing', 'resolved'],
      statuses: ['pending', 'failed', null, 'delivered'],
    })
  })

  it('AC-6: a resolved nobody took is sent again by the next resolve, once', async () => {
    expect(
      await told('unheard', [
        { raise: 'warning', ...both('take') },
        { raise: null, ...both('refuse') },
        { raise: null, ...both('take') },
        { raise: null, ...both('take') },
      ]),
    ).toEqual({
      sent: ['firing', 'resolved', 'resolved'],
      statuses: ['delivered', 'failed', 'delivered', null],
    })
  })

  it('AC-6: a rise in severity is sent, a fall or the same severity is not', async () => {
    const { sent, statuses } = await told('rising', [
      { raise: 'warning', ...both('take') },
      { raise: 'warning', ...both('take') },
      { raise: 'critical', ...both('take') },
      { raise: 'warning', ...both('take') },
    ])
    expect(sent).toHaveLength(statuses.filter((s) => s !== null).length)
    expect(statuses).toEqual(['delivered', null, 'delivered', null])
  })
})
