import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { NotificationSeverity } from '@nymbalhq/types'
import { createLogger } from '../../src/logger.js'
import { createNotifier } from '../../src/notifications/notifier.js'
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

// A key that is firing and is raised about something further. A raise may name its subjects one by one (orders, say);
// each notification keeps those the firing has told, and a raise with one it has not told is sent, at most once in six
// hours. The clock moves between raises and nothing here retries, so every push is a decision of `raise` or `resolve`.

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const SIX_HOURS = 6 * HOUR
const SEVERITIES: readonly NotificationSeverity[] = ['info', 'warning', 'critical']
const rank = (severity: NotificationSeverity) => SEVERITIES.indexOf(severity)
/** One the start of another, and one with the characters a list is written with: an order number may hold any. */
const SUBJECTS = ['NYM-1', 'NYM-10', 'NYM,2', 'NYM "3"'] as const

let bench: Bench
beforeAll(async () => {
  bench = await openBench()
}, 60_000)
afterAll(async () => {
  await bench?.close()
})

/** The subjects a notification's data holds, a JSON array as a string; undefined when it has none. */
const subjectsIn = (data: Record<string, unknown>): string[] | undefined =>
  data['subjects'] === undefined ? undefined : (JSON.parse(String(data['subjects'])) as string[])

interface Step {
  /** How long after the step before. */
  after: number
  /** The severity raised, or null to resolve. */
  raise: NotificationSeverity | null
  subjects?: readonly string[]
  push: Answer
  mail: Answer
}

/** Runs the steps on one key: what each call answered, what the push provider was given and what is stored. */
async function run(key: string, steps: readonly Step[]) {
  const push = pushChannel()
  const mail = mailChannel()
  const clock = clockAt(START)
  const notifier = bench.notifier({
    push,
    mail: { channel: mail, to: ['ops@shop.example'] },
    clock,
  })
  const answers: Array<string | null> = []
  for (const [i, step] of steps.entries()) {
    clock.advance(step.after)
    push.answer = () => step.push
    mail.answer = () => step.mail
    const title = `step ${i}`
    const report =
      step.raise === null
        ? await notifier.resolve(key, { ...RECOVERED, title })
        : await notifier.raise(
            fault(key, {
              severity: step.raise,
              title,
              data: { check: 'webhooks' },
              ...(step.subjects !== undefined && { subjects: step.subjects }),
            }),
          )
    answers.push(report?.status ?? null)
  }
  const told = (n: {
    state: string
    severity: string
    title: string
    data: Record<string, unknown>
  }) => ({
    state: n.state,
    severity: n.severity,
    title: n.title,
    check: n.data['check'],
    subjects: subjectsIn(n.data),
  })
  return {
    answers,
    pushed: push.received.map(({ notification }) => told(notification)),
    stored: (await notificationRows(bench.raw, key)).map((row) => ({
      ...told(row),
      status: row.status,
    })),
  }
}

// ─── The model ──────────────────────────────────────────────────────────────────────────────────────────────────────

interface ModelRow {
  state: 'firing' | 'resolved'
  severity: NotificationSeverity
  title: string
  check: string | undefined
  subjects: string[] | undefined
  status: string
  at: number
  /** Some channel took it. */
  taken: boolean
}

/** What the rule gives for the steps: each answer, and every row written. */
function model(steps: readonly Step[]): { answers: Array<string | null>; rows: ModelRow[] } {
  const rows: ModelRow[] = []
  let at = 0
  const answers = steps.map((step, i) => {
    at += step.after
    const current = rows.filter((r) => r.status === 'pending' || r.taken).at(-1)
    const firing = current?.state === 'firing' ? current : undefined
    const before = firing?.subjects ?? []
    const own = [...(step.subjects ?? [])]
    if (step.raise === null) {
      if (firing === undefined) return null
    } else if (firing !== undefined && rank(step.raise) <= rank(firing.severity)) {
      const further =
        rank(step.raise) === rank(firing.severity) &&
        own.some((subject) => !before.includes(subject)) &&
        at - firing.at >= SIX_HOURS
      if (!further) return null
    }
    for (const row of rows) if (row.status === 'pending') row.status = 'superseded'
    const all = [...own, ...before.filter((subject) => !own.includes(subject))]
    const sent = [step.push, step.mail]
    const status = sent.includes('fail')
      ? 'pending'
      : sent.includes('refuse')
        ? 'failed'
        : 'delivered'
    rows.push({
      state: step.raise === null ? 'resolved' : 'firing',
      severity: step.raise ?? 'info',
      title: `step ${i}`,
      check: step.raise === null ? undefined : 'webhooks',
      subjects: step.raise === null || all.length === 0 ? undefined : all,
      status,
      at,
      taken: sent.includes('take'),
    })
    return status
  })
  return { answers, rows }
}

const arbAnswer = fc.oneof(
  { weight: 3, arbitrary: fc.constant<Answer>('take') },
  { weight: 2, arbitrary: fc.constantFrom(...ANSWERS) },
)
const arbStep: fc.Arbitrary<Step> = fc
  .record({
    after: fc.oneof(
      fc.constantFrom(0, HOUR, SIX_HOURS - 1, SIX_HOURS, 7 * HOUR),
      fc.integer({ min: 0, max: 13 * HOUR }),
    ),
    raise: fc.oneof(
      { weight: 4, arbitrary: fc.constant('critical' as const) },
      { weight: 3, arbitrary: fc.constantFrom(...SEVERITIES) },
      { weight: 1, arbitrary: fc.constant(null) },
    ),
    subjects: fc.option(fc.shuffledSubarray([...SUBJECTS]), { nil: undefined, freq: 5 }),
    push: arbAnswer,
    mail: arbAnswer,
  })
  .map(({ subjects, ...step }) => ({ ...step, ...(subjects !== undefined && { subjects }) }))

describe('AC-1: a raise about something further while its key is firing', () => {
  // Kills: a further order never told; a push for the same orders or fewer; two further pushes within six hours; a
  // check that names no subjects starting to repeat; a subject taken for told because another's number begins with it.
  it('AC-1: property: for any raises, with subjects or none, and resolves over hours, with channels that take, refuse or fail each push, the pushes, the null answers and the subjects each notification keeps are what the rule gives', async () => {
    let n = 0
    await fc.assert(
      fc.asyncProperty(fc.array(arbStep, { minLength: 1, maxLength: 12 }), async (steps) => {
        n += 1
        const expected = model(steps)

        const got = await run(`further${n}.`, steps)

        expect(got.answers).toEqual(expected.answers)
        const said = ({ state, severity, title, check, subjects }: ModelRow) => ({
          state,
          severity,
          title,
          check,
          subjects,
        })
        expect(got.pushed).toEqual(expected.rows.map(said))
        expect(got.stored).toEqual(expected.rows.map((r) => ({ ...said(r), status: r.status })))
      }),
      { numRuns: 200 },
    )
  }, 120_000)
})

describe('AC-2: what counts as told', () => {
  const [A, B] = ['NYM-1', 'NYM-2']
  const raise = (after: number, subjects: string[], answer: Answer = 'take'): Step => ({
    after,
    raise: 'critical',
    subjects,
    push: answer,
    mail: answer,
  })
  const resolve = (after: number): Step => ({ after, raise: null, push: 'take', mail: 'take' })
  const sent = (pushed: Awaited<ReturnType<typeof run>>['pushed']) =>
    pushed.map((p) => [p.state, p.subjects])

  // Kills: a lost alert silencing the orders it named, or starting the six hours again.
  it('AC-2: a further firing every channel refused is raised again by the next raise a minute later, and once taken it is not repeated', async () => {
    const { answers, pushed } = await run('refused', [
      raise(0, [A]),
      raise(SIX_HOURS, [B, A], 'refuse'),
      raise(MINUTE, [B, A]),
      raise(SIX_HOURS, [B, A]),
    ])

    expect(answers).toEqual(['delivered', 'failed', 'delivered', null])
    expect(sent(pushed)).toEqual([
      ['firing', [A]],
      ['firing', [B, A]],
      ['firing', [B, A]],
    ])
  })

  // Kills: an order the provider could not be asked about for one run told twice.
  it('AC-2: an order told, then left out of a further push, is still told: raised again six hours later it sends nothing', async () => {
    const { answers, pushed } = await run('left-out', [
      raise(0, [A]),
      raise(SIX_HOURS, [B]),
      raise(SIX_HOURS, [A, B]),
    ])

    expect(answers).toEqual(['delivered', 'delivered', null])
    expect(sent(pushed)).toEqual([
      ['firing', [A]],
      ['firing', [B, A]],
    ])
  })

  // Kills: a new firing that inherits what an old one told, and so says nothing of an order held again.
  it('AC-2: a resolve ends what was told: the same order raised after it fires again, and a firing after that keeps its own subjects alone', async () => {
    const { answers, pushed } = await run('ended', [
      raise(0, [A]),
      resolve(MINUTE),
      raise(MINUTE, [A]),
      resolve(MINUTE),
      raise(MINUTE, [B]),
    ])

    expect(answers).not.toContain(null)
    expect(sent(pushed)).toEqual([
      ['firing', [A]],
      ['resolved', undefined],
      ['firing', [A]],
      ['resolved', undefined],
      ['firing', [B]],
    ])
  })

  // Kills: what was told read before the write lock is held, so that two overlapping runs both push.
  it('AC-2: two processes raising the same further order at once send it once', async () => {
    const push = pushChannel()
    const clock = clockAt(START)
    const [one, other] = [bench.notifier({ push, clock }), bench.notifier({ push, clock })]
    await one.raise(fault('overlap', { subjects: [A] }))
    clock.advance(SIX_HOURS)

    const reports = await Promise.all(
      [one, other].map((n) => n.raise(fault('overlap', { subjects: [B, A] }))),
    )

    expect(reports.filter((r) => r !== null)).toHaveLength(1)
    expect(push.received.map((d) => subjectsIn(d.notification.data))).toEqual([[A], [B, A]])
  })

  // Kills: an alert dropped, or one naming orders it was not raised for, because the database is down with the store.
  it('AC-2: with no store every raise with subjects is a push with its own', async () => {
    const push = pushChannel()
    const notifier = createNotifier({
      adapter: push.adapter,
      email: null,
      storeInfo: STORE_INFO,
      logger: createLogger({ pretty: false, level: 'silent' }),
      now: () => START,
    })

    const first = await notifier.raise(fault('direct', { subjects: [A] }))
    const second = await notifier.raise(fault('direct', { subjects: [B] }))

    expect([first?.status, second?.status]).toEqual(['delivered', 'delivered'])
    expect(push.received.map((d) => subjectsIn(d.notification.data))).toEqual([[A], [B]])
  })
})
