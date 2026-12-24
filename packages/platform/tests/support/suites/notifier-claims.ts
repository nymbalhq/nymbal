import fc from 'fast-check'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { DeliveryReport, Notifier } from '../../../src/notifications/notifier.js'
import {
  ANSWERS,
  eventually,
  fault,
  mailChannel,
  notificationRows,
  onlyRow,
  openBench,
  pushChannel,
  RECOVERED,
  START,
  type Answer,
  type Bench,
  type PushChannel,
} from '../notifications.js'
import { clockAt } from '../replica.js'
import type { Dialect } from '../kernel.js'

// Who may send a row. The cron run and every server deliver from one table, so an attempt belongs to the caller that
// claimed it, for a lease of twice the channel's bound. Each notifier here has a store of its own on one database, as
// separate processes have; they share one channel, whose sends stay open until the test answers them, and one clock.
// A send held open is a slow receiver; one never answered before its lease has passed is a process that died.

/** The channel's bound, long in real time so that no send here is cut off by it. */
const CHANNEL_TIMEOUT_MS = 60_000
const LEASE_MS = 2 * CHANNEL_TIMEOUT_MS
/** Past the wait after a first attempt (4 s) and any lease. */
const DUE_MS = LEASE_MS + 4_000
const MAX_ATTEMPTS = 6

interface HeldSend {
  id: string
  answer(as: Answer): void
}

/** A channel that holds every send open until the test answers it, or, given an answer, answers each at once. */
function heldChannel(): {
  push: PushChannel
  sends: HeldSend[]
  answering(as: Answer | 'hold'): void
} {
  const push = pushChannel()
  const sends: HeldSend[] = []
  let mode: Answer | 'hold' = 'hold'
  push.answer = ({ notification }) =>
    mode === 'hold'
      ? new Promise<Answer>((resolve) => sends.push({ id: notification.id, answer: resolve }))
      : mode
  return {
    push,
    sends,
    answering(as) {
      mode = as
    },
  }
}

/** `call`'s answer; throws, naming `what`, when it is still running after 5 s: it waits on a send it should not make. */
async function settles<T>(call: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const hung = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what}: still running after 5 s`)), 5_000)
  })
  try {
    return await Promise.race([call, hung])
  } finally {
    clearTimeout(timer)
  }
}

export function notifierClaimsSuite(
  dialect: Dialect,
  fresh: () => Promise<{ target: string; drop(): Promise<void> } | undefined>,
): void {
  describe(`who may send a notification (${dialect})`, () => {
    let database: { target: string; drop(): Promise<void> } | undefined
    let bench: Bench
    const channel = heldChannel()
    const clock = clockAt(START)
    /** One notifier per process that could deliver. */
    let notifiers: Notifier[] = []

    beforeAll(async () => {
      database = await fresh()
      bench = await openBench(database && { dialect, target: database.target })
      notifiers = Array.from({ length: 5 }, () =>
        bench.notifier({ push: channel.push, clock, channelTimeoutMs: CHANNEL_TIMEOUT_MS }),
      )
    }, 60_000)

    afterAll(async () => {
      await bench?.close()
      await database?.drop()
    })

    /** Settles whatever is still pending, so that it does not fall due in the next case. */
    async function settleAll(): Promise<void> {
      channel.answering('refuse')
      for (const send of channel.sends) send.answer('refuse')
      clock.advance(DUE_MS)
      await notifiers[0]!.deliverDue()
      channel.answering('hold')
    }
    afterEach(settleAll)

    let keys = 0
    const nextKey = () => `claim${(keys += 1)}`

    /** A pending row whose first attempt failed, due now. */
    async function dueRow(): Promise<{ key: string; id: string }> {
      const key = nextKey()
      channel.answering('fail')
      const report = await notifiers[0]!.raise(fault(key))
      channel.answering('hold')
      clock.advance(DUE_MS)
      return { key, id: report!.id }
    }

    const heldFor = (id: string) => channel.sends.filter((s) => s.id === id)
    /** `k` calls at once from as many processes, and the one send they make, held open; the calls are still running. */
    async function claimedBy(k: number, id: string, attempt: number) {
      const before = heldFor(id).length
      const calls = notifiers.slice(0, k).map((n) => n.deliverDue())
      await eventually(() => heldFor(id).length > before, `attempt ${attempt} of ${id}`)
      return {
        send: heldFor(id).at(-1)!,
        calls: Promise.all(calls).then((reports: DeliveryReport[][]) => reports.flat()),
      }
    }

    // Kills: the CLI and the sweeper both sending a slow attempt; a late answer reopening or settling a row it no
    // longer owns.
    it(`AC-8: k callers at once send one request; none sends while it is held inside its lease; past the lease one claims the next attempt, and the first one's late answer changes nothing, before or after the row settles (${dialect})`, async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.record({
            k: fc.integer({ min: 2, max: 5 }),
            inside: fc.integer({ min: 0, max: LEASE_MS - 1 }),
            beyond: fc.integer({ min: 0, max: LEASE_MS }),
            late: fc.constantFrom(...ANSWERS),
            next: fc.constantFrom(...ANSWERS),
            lateAfterSettled: fc.boolean(),
          }),
          async ({ k, inside, beyond, late, next, lateAfterSettled }) => {
            const { key, id } = await dueRow()
            const claimedAt = clock.now().getTime()

            const first = await claimedBy(k, id, 2)
            clock.set(new Date(claimedAt + inside))
            const within = await settles(
              Promise.all(notifiers.map((n) => n.deliverDue())),
              'deliverDue inside the lease',
            )
            expect(within.flat()).toEqual([])
            expect(heldFor(id)).toHaveLength(1)
            expect((await onlyRow(bench.raw, key)).attempts).toBe(2)

            clock.set(new Date(claimedAt + LEASE_MS + beyond))
            const second = await claimedBy(k, id, 3)
            const claimed = await onlyRow(bench.raw, key)
            expect(claimed).toMatchObject({ status: 'pending', attempts: 3 })

            if (!lateAfterSettled) {
              first.send.answer(late)
              await settles(first.calls, 'the first caller')
              expect(await onlyRow(bench.raw, key)).toEqual(claimed)
            }
            second.send.answer(next)
            const answers = await settles(second.calls, 'the second caller')
            const after = await onlyRow(bench.raw, key)
            if (lateAfterSettled) {
              first.send.answer(late)
              await settles(first.calls, 'the first caller')
              expect(await onlyRow(bench.raw, key)).toEqual(after)
            }

            const status = { take: 'delivered', refuse: 'failed', fail: 'pending' }[next]
            expect(answers).toEqual([expect.objectContaining({ id, status, attempts: 3 })])
            expect(after).toMatchObject({ status, attempts: 3 })
            expect(after.deliveredAt !== null).toBe(next === 'take')
            expect(heldFor(id)).toHaveLength(2)

            await settleAll()
          },
        ),
        // A failing run leaves sends open, which a shrunk run would meet.
        { numRuns: dialect === 'sqlite' ? 25 : 12, endOnFailure: true },
      )
    }, 120_000)

    // Kills: the server's tick sending a push the cron run has just made and is still waiting on.
    it(`AC-8: right after a raise, while its own send is held, a delivery from another process sends nothing; once the lease has passed it takes the row over (${dialect})`, async () => {
      const key = nextKey()
      const raising = notifiers[0]!.raise(fault(key))
      await eventually(
        () => channel.sends.length > 0 && channel.push.received.at(-1)?.notification.key === key,
        'the raise’s send',
      )
      const { id } = await onlyRow(bench.raw, key)

      clock.advance(LEASE_MS - 1)
      const inside = await settles(
        Promise.all(notifiers.slice(1).map((n) => n.deliverDue())),
        'deliverDue right after a raise',
      )
      const sentInside = heldFor(id).length
      clock.advance(1)
      const taken = await claimedBy(2, id, 2)
      taken.send.answer('take')
      const [report] = await settles(taken.calls, 'the caller that took the row over')
      const settled = await onlyRow(bench.raw, key)
      heldFor(id)[0]!.answer('fail')
      await settles(raising, 'the raise')

      expect(inside.flat()).toEqual([])
      expect(sentInside).toBe(1)
      expect(report).toMatchObject({ id, status: 'delivered', attempts: 2 })
      expect(await onlyRow(bench.raw, key)).toEqual(settled)
    }, 60_000)

    it(`AC-8: a firing still being sent when its key resolves is superseded, and its late answer, taken, does not mark it delivered (${dialect})`, async () => {
      const key = nextKey()
      const raising = notifiers[0]!.raise(fault(key))
      await eventually(
        () => channel.push.received.at(-1)?.notification.key === key,
        'the raise’s send',
      )
      const { id } = await onlyRow(bench.raw, key)
      channel.answering('take')
      const resolved = await settles(notifiers[1]!.resolve(key, RECOVERED), 'resolve')
      channel.answering('hold')
      const before = (await notificationRows(bench.raw, key)).filter((r) => r.key === key)

      heldFor(id)[0]!.answer('take')
      await settles(raising, 'the raise')
      const after = (await notificationRows(bench.raw, key)).filter((r) => r.key === key)

      expect(resolved).toMatchObject({ state: 'resolved', status: 'delivered' })
      expect(before.map((r) => [r.state, r.status, r.deliveredAt === null])).toEqual([
        ['firing', 'superseded', true],
        ['resolved', 'delivered', false],
      ])
      expect(after).toEqual(before)
    }, 60_000)

    // Kills: a process that dies on every attempt leaving a row pending for ever, which silences its key.
    it(`AC-8: a row whose six attempts all died with their process is failed at the next delivery without a send, and its key is raised again (${dialect})`, async () => {
      const key = nextKey()
      const dying = [notifiers[0]!.raise(fault(key)) as Promise<unknown>]
      await eventually(
        () => channel.push.received.at(-1)?.notification.key === key,
        'the raise’s send',
      )
      const { id } = await onlyRow(bench.raw, key)
      for (let attempt = 2; attempt <= MAX_ATTEMPTS; attempt += 1) {
        clock.advance(LEASE_MS)
        dying.push((await claimedBy(1, id, attempt)).calls)
      }
      const last = await onlyRow(bench.raw, key)

      clock.advance(LEASE_MS)
      const reports = await settles(notifiers[1]!.deliverDue(), 'deliverDue at six attempts')
      const settled = await onlyRow(bench.raw, key)
      const sent = heldFor(id).length
      channel.answering('refuse')
      const again = await notifiers[2]!.raise(fault(key))
      channel.answering('hold')
      for (const send of heldFor(id)) send.answer('take')
      await settles(Promise.all(dying), 'the late answers')

      expect(last).toMatchObject({ status: 'pending', attempts: MAX_ATTEMPTS })
      expect(reports).toEqual([expect.objectContaining({ id, status: 'failed' })])
      expect(settled).toMatchObject({ status: 'failed', attempts: MAX_ATTEMPTS, deliveredAt: null })
      expect(sent).toBe(MAX_ATTEMPTS)
      expect(again).toMatchObject({ key, state: 'firing' })
      expect((await notificationRows(bench.raw, key)).find((r) => r.id === id)).toEqual(settled)
    }, 60_000)

    // Kills: a send made inside a transaction, which on SQLite holds the store's one connection: a slow receiver would
    // stall every cart and checkout.
    it(`AC-8: while a raise's send, or a retry's, is held open, another transaction on the same store completes (${dialect})`, async () => {
      const store = bench.open()
      const mine = bench.notifier(
        { push: channel.push, clock, channelTimeoutMs: CHANNEL_TIMEOUT_MS },
        store,
      )
      const outcomes: string[] = []
      const during = async (call: Promise<unknown>, key: string, attempt: number) => {
        await eventually(async () => {
          const row = (await notificationRows(bench.raw, key)).find((r) => r.key === key)
          return row?.attempts === attempt && heldFor(row.id).length > 0
        }, `attempt ${attempt} held`)
        const { id } = await onlyRow(bench.raw, key)
        outcomes.push(
          await settles(
            store.transaction(async () => `committed during attempt ${attempt}`),
            'a transaction beside a held send',
          ),
        )
        heldFor(id).at(-1)!.answer('refuse')
        await settles(call, `the send of attempt ${attempt}`)
      }

      const raised = nextKey()
      await during(mine.raise(fault(raised)), raised, 1)
      const retried = await dueRow()
      await during(mine.deliverDue(), retried.key, 2)

      expect(outcomes).toEqual(['committed during attempt 1', 'committed during attempt 2'])
      expect((await onlyRow(bench.raw, retried.key)).status).toBe('failed')
    }, 60_000)

    // Kills: a retry that a second channel takes moving the time the row was first taken.
    it(`AC-9: a row an address took while the push failed is delivered when the push takes the retry, and stays delivered as of the address (${dialect})`, async () => {
      const key = nextKey()
      const push = pushChannel()
      push.answer = () => (push.received.length === 1 ? 'fail' : 'take')
      const notifier = bench.notifier({
        push,
        mail: { channel: mailChannel(), to: ['owner@shop.example'] },
        clock,
      })
      const taken = clock.now().toISOString()

      await notifier.raise(fault(key))
      const first = await onlyRow(bench.raw, key)
      clock.advance(DUE_MS)
      await notifier.deliverDue()
      const second = await onlyRow(bench.raw, key)

      expect([first.status, first.deliveredAt]).toEqual(['pending', taken])
      expect([second.status, second.attempts, second.deliveredAt]).toEqual(['delivered', 2, taken])
    }, 60_000)

    // Kills: the row's time or what it named read wrongly from this dialect's columns, so that a further subject is
    // never told, or is told again every six hours.
    it(`AC-2: a further subject is told once six hours have passed, with those told before it, and then not again (${dialect})`, async () => {
      const key = nextKey()
      const sixHours = 6 * 60 * 60 * 1000
      const notifier = bench.notifier({ push: pushChannel(), clock })
      const raise = async (after: number, subjects: string[]) => {
        clock.advance(after)
        return (await notifier.raise(fault(key, { subjects })))?.status ?? null
      }

      expect([
        await raise(0, ['NYM-1']),
        await raise(sixHours - 1, ['NYM-2']),
        await raise(1, ['NYM-2']),
        await raise(sixHours, ['NYM-2', 'NYM-1']),
      ]).toEqual(['delivered', null, 'delivered', null])
      const told = (await notificationRows(bench.raw, key)).filter((row) => row.key === key)
      expect(told.map((row) => JSON.parse(String(row.data['subjects'])))).toEqual([
        ['NYM-1'],
        ['NYM-2', 'NYM-1'],
      ])
    }, 60_000)
  })
}
