import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { NymbalConfig } from '@nymbalhq/config'
import {
  renderEmailTemplate,
  type EmailAdapter,
  type NotificationDelivery,
  type NotificationsAdapter,
  type TransactionalEmail,
} from '@nymbalhq/types'
import { createNotConfiguredAdapter } from '../../src/adapters/not-configured.js'
import { FREE_TEXT_EMAIL } from '../../src/customer-fields.js'
import { createLogger } from '../../src/logger.js'
import { createNotifier } from '../../src/notifications/notifier.js'
import { createKernel } from '../support/kernel.js'
import {
  fault,
  mailChannel,
  notificationRows,
  onlyRow,
  openBench,
  pushChannel,
  RECOVERED,
  START,
  STORE_INFO,
  type Bench,
} from '../support/notifications.js'
import { openRaw } from '../support/raw.js'
import { clockAt } from '../support/replica.js'
import { recordingLogger } from '../support/stuck-proposals.js'

// Who is told, and what they are told. A notification goes to the push provider and to each address, together; each
// channel settles on its own, so one that is broken never repeats or blocks another. No customer's address leaves in
// one. Without a database the same rules hold, and the notifier tries on the spot instead of leaving it for later.

const A = 'owner@shop.example'
const B = 'ops@shop.example'
const LONG = 3_000_000

let bench: Bench
beforeAll(async () => {
  bench = await openBench()
}, 60_000)
afterAll(async () => {
  await bench?.close()
})

const rendered = (mail: TransactionalEmail) => renderEmailTemplate(mail.template, mail.vars)

/** The subjects each address was mailed, in order. */
function subjects(mails: TransactionalEmail[]): Record<string, string[]> {
  const byAddress: Record<string, string[]> = {}
  for (const mail of mails) (byAddress[mail.to] ??= []).push(rendered(mail).subject)
  return byAddress
}

/** A kernel whose notifications go to `block`; `email` is injected as the store's email adapter when given. */
function kernelTelling(
  block: Record<string, unknown>,
  over: { email?: EmailAdapter; logger?: ReturnType<typeof recordingLogger> } = {},
) {
  return createKernel({
    dialect: 'sqlite',
    configure: (config) =>
      ({
        ...config,
        commerce: {
          ...config.commerce,
          notifications: block,
          ...(over.email !== undefined && { email: { provider: 'custom' } }),
        },
      }) as NymbalConfig,
    appOptions: { ...(over.email !== undefined && { adapters: { email: over.email } }) },
    ...(over.logger !== undefined && { logger: over.logger }),
  })
}

describe('AC-9: the addresses are channels of their own', () => {
  // Kills: a log line counting as having told anyone while there is somebody to tell.
  it('AC-9: with two addresses and the native provider, a raise mails each once and so does its resolve, under the store’s name, and the row’s channels are the two addresses', async () => {
    const mail = mailChannel()
    const k = await kernelTelling({ provider: 'native', email: [A, B] }, { email: mail.adapter })
    try {
      const input = { title: 'The store is down', summary: 'health answered 503' }
      const raised = await k.app.notifier.raise(fault('mailed', { ...input, severity: 'critical' }))
      const firing = mail.sent.splice(0)
      const resolved = await k.app.notifier.resolve('mailed', {
        ...RECOVERED,
        title: 'The store is back',
      })
      const recovery = mail.sent.splice(0)
      const rows = await notificationRows(openRaw(k.dialect, k.target), 'mailed')
      const name = k.config.store.name

      expect(subjects(firing)).toEqual({
        [A]: [`[${name}] The store is down`],
        [B]: [`[${name}] The store is down`],
      })
      expect(subjects(recovery)).toEqual({
        [A]: [`[${name}] Resolved: The store is back`],
        [B]: [`[${name}] Resolved: The store is back`],
      })
      for (const { text } of firing.map(rendered)) {
        for (const part of [input.summary, 'critical', 'mailed']) expect(text).toContain(part)
      }
      expect([raised?.status, resolved?.status]).toEqual(['delivered', 'delivered'])
      expect(rows.map((r) => r.channels)).toEqual([
        { [`email:${A}`]: 'delivered', [`email:${B}`]: 'delivered' },
        { [`email:${A}`]: 'delivered', [`email:${B}`]: 'delivered' },
      ])
    } finally {
      await k.close()
    }
  }, 60_000)

  // Kills: a retry that sends every channel again because one of them failed, or moves when the row was first taken.
  it('AC-9: with a push provider and two addresses, whichever of them fail the first time, the retry sends those alone and the notification is then delivered, as of the first channel that took it', async () => {
    let run = 0
    const channels = ['webhook', `email:${A}`, `email:${B}`]
    await fc.assert(
      fc.asyncProperty(fc.subarray(channels, { minLength: 1 }), async (broken) => {
        run += 1
        const key = `retry${run}`
        const failsOnce = new Set(broken)
        const answer = (channel: string) => (failsOnce.delete(channel) ? 'fail' : 'take')
        const push = pushChannel('webhook')
        push.answer = () => answer('webhook')
        const mail = mailChannel()
        mail.answer = ({ to }) => answer(`email:${to}`)
        const clock = clockAt(START)
        const notifier = bench.notifier({ push, mail: { channel: mail, to: [A, B] }, clock })

        await notifier.raise(fault(key))
        const first = await onlyRow(bench.raw, key)
        clock.advance(LONG)
        await notifier.deliverDue()
        const second = await onlyRow(bench.raw, key)

        expect(first.status).toBe('pending')
        expect(first.channels).toEqual(
          Object.fromEntries(
            channels.map((c) => [c, broken.includes(c) ? 'pending' : 'delivered']),
          ),
        )
        const sends = (channel: string) =>
          channel === 'webhook'
            ? push.received.length
            : mail.sent.filter((m) => `email:${m.to}` === channel).length
        expect(Object.fromEntries(channels.map((c) => [c, sends(c)]))).toEqual(
          Object.fromEntries(channels.map((c) => [c, broken.includes(c) ? 2 : 1])),
        )
        expect(second).toMatchObject({ status: 'delivered', attempts: 2 })
        // Delivered when the first channel took it, which a later one does not move.
        const firstTook = broken.length < channels.length
        const retried = new Date(START.getTime() + LONG).toISOString()
        expect([first.deliveredAt, second.deliveredAt]).toEqual(
          firstTook ? [START.toISOString(), START.toISOString()] : [null, retried],
        )
      }),
      { numRuns: 14 },
    )
  }, 60_000)

  // Kills: a receiver that refuses the push being called again for as long as an address is still to be reached.
  it('AC-9: a push that answers 400 while an address throws once gets one request, the address gets its mail, and the row ends failed naming the push', async () => {
    const push = pushChannel('webhook')
    push.answer = () => 'refuse'
    const mail = mailChannel()
    let throws = true
    mail.answer = () => {
      const answer = throws ? 'fail' : 'take'
      throws = false
      return answer
    }
    const clock = clockAt(START)
    const notifier = bench.notifier({ push, mail: { channel: mail, to: [A] }, clock })

    await notifier.raise(fault('mixed'))
    const between = await onlyRow(bench.raw, 'mixed')
    clock.advance(LONG)
    const [report] = await notifier.deliverDue()
    const settled = await onlyRow(bench.raw, 'mixed')

    expect(between.channels).toEqual({ webhook: 'refused', [`email:${A}`]: 'pending' })
    expect(push.received).toHaveLength(1)
    expect(mail.sent).toHaveLength(2)
    expect(report).toMatchObject({ status: 'failed', attempts: 2 })
    expect(settled.channels).toEqual({ webhook: 'refused', [`email:${A}`]: 'delivered' })
    expect(settled.lastError).toContain('webhook')
    expect(settled.deliveredAt).toBe(clock.now().toISOString())
  })

  it('AC-9: an address the provider does not accept is refused for good: it is mailed once and the row is failed naming it', async () => {
    const push = pushChannel('webhook')
    const mail = mailChannel()
    mail.answer = ({ to }) => (to === B ? 'refuse' : 'take')
    const clock = clockAt(START)
    const notifier = bench.notifier({ push, mail: { channel: mail, to: [A, B] }, clock })

    const raised = await notifier.raise(fault('unaccepted'))
    clock.advance(LONG)
    const later = await notifier.deliverDue()
    const row = await onlyRow(bench.raw, 'unaccepted')

    expect(raised).toMatchObject({ status: 'failed', attempts: 1 })
    expect(later).toEqual([])
    expect(mail.sent.map((m) => m.to).sort()).toEqual([A, B].sort())
    expect(row.channels).toEqual({
      webhook: 'delivered',
      [`email:${A}`]: 'delivered',
      [`email:${B}`]: 'refused',
    })
    expect(push.received).toHaveLength(row.attempts)
  })

  // Kills: a mail the native provider only writes to the log counted as an alert somebody got.
  it('AC-9: with the native email provider the boot log warns that the addresses get nothing, and they are no channel', async () => {
    const logger = recordingLogger()
    const k = await kernelTelling({ provider: 'native', email: [A, B] }, { logger })
    try {
      const warned = logger.problems.filter((line) => line.includes('commerce.notifications.email'))
      const raised = await k.app.notifier.raise(fault('unmailed'))
      const row = await onlyRow(openRaw(k.dialect, k.target), 'unmailed')

      expect(warned).toHaveLength(1)
      expect(Object.keys(row.channels)).toEqual([k.app.adapters.notifications.providerName])
      expect(row.status).toBe(raised?.status)
    } finally {
      await k.close()
    }
  }, 60_000)
})

// ─── What leaves in a notification ──────────────────────────────────────────────────────────────────────────────────

const REMOVED = '[address removed]'
const TITLE_MAX = 120
const SUMMARY_MAX = 1000
const LAST_ERROR_MAX = 500

const localPart = fc.stringMatching(/^[a-z][a-z0-9._+-]{2,14}[a-z0-9]$/)
const domain = fc.stringMatching(/^[a-z][a-z0-9]{1,8}(-[a-z0-9]{1,5})?(\.[a-z]{2,6}){1,2}$/)
const customer = fc
  .tuple(localPart, domain, fc.boolean())
  .map(([local, at, upper]) => (upper ? `${local}@${at}`.toUpperCase() : `${local}@${at}`))

/** `length` characters of plain words, ending in a space. */
const filler = (length: number) => 'the check said '.repeat(Math.ceil(length / 15)).slice(-length)

interface Text {
  text: string
  /** What it must become, before it is cut. */
  clean: string
  addresses: string[]
}
const written = (parts: ReadonlyArray<{ filler: number } | { address: string }>): Text => {
  const joined = (address: (a: string) => string) =>
    parts
      .map((p) =>
        'address' in p ? `${address(p.address)} ` : p.filler > 0 ? filler(p.filler) : '',
      )
      .join('')
  return {
    text: joined((a) => a),
    clean: joined(() => REMOVED),
    addresses: parts.flatMap((p) => ('address' in p ? [p.address] : [])),
  }
}

/** A text of words and customers' addresses, half the time with one lying across character `max`, where it is cut. */
const textWith = (max: number): fc.Arbitrary<Text> => {
  const address = customer.map((a) => ({ address: a }))
  const words = fc.nat({ max }).map((n) => ({ filler: n }))
  return fc.oneof(
    fc.array(fc.oneof(address, words), { minLength: 1, maxLength: 4 }).map(written),
    fc
      .tuple(customer, fc.nat())
      .map(([a, n]) => written([{ filler: max - 1 - (n % (a.length - 1)) }, { address: a }])),
  )
}

/** The addresses `text` still shows, whole or cut off after their `@`. */
const shown = (text: string, addresses: string[]) => [
  ...(text.match(FREE_TEXT_EMAIL) ?? []),
  ...addresses.filter((a) => text.includes(a.slice(0, a.indexOf('@') + 1))),
]

/** `text` is `clean`, or, when that is over `max`, its beginning, cut to at most `max` characters. */
function expectCut(text: string, clean: string, max: number): void {
  expect(text.length).toBeLessThanOrEqual(max)
  if (clean.length <= max) expect(text).toBe(clean)
  else expect(text.slice(0, max - 10)).toBe(clean.slice(0, max - 10))
}

describe('AC-10: no customer’s address leaves in a notification', () => {
  it('AC-10: for any texts holding addresses, the stored row, the push body, the mail and the stored error hold none, the rest of the text stays, and a long title, summary or error is cut to its bound', async () => {
    let run = 0
    await fc.assert(
      fc.asyncProperty(
        textWith(TITLE_MAX),
        textWith(SUMMARY_MAX),
        textWith(60),
        textWith(LAST_ERROR_MAX),
        async (title, summary, note, error) => {
          run += 1
          const key = `private${run}`
          const push = pushChannel('webhook')
          push.adapter.notify = async (delivery: NotificationDelivery) => {
            push.received.push(structuredClone(delivery))
            return { delivered: false, retryable: false, detail: error.text }
          }
          const mail = mailChannel()
          const notifier = bench.notifier({
            push,
            mail: { channel: mail, to: [A] },
            clock: clockAt(START),
          })

          const report = await notifier.raise(
            fault(key, {
              title: title.text,
              summary: summary.text,
              data: { note: note.text, orders: 3, open: true },
            }),
          )

          const row = await onlyRow(bench.raw, key)
          const [{ notification }] = push.received as [(typeof push.received)[number]]
          const [mailed] = mail.sent as [TransactionalEmail]
          const addresses = [title, summary, note, error].flatMap((t) => t.addresses)
          for (const [where, text] of Object.entries({
            row: Object.values({ ...row, channels: '' })
              .map((v) => (typeof v === 'string' ? v : JSON.stringify(v)))
              .join('\n'),
            push: JSON.stringify(push.received),
            mail: `${JSON.stringify(mailed.vars)}\n${rendered(mailed).subject}\n${rendered(mailed).text}`,
            report: report?.lastError ?? '',
          })) {
            expect(shown(text, addresses), where).toEqual([])
          }
          for (const told of [row, notification]) {
            expectCut(told.title, title.clean, TITLE_MAX)
            expectCut(told.summary, summary.clean, SUMMARY_MAX)
            expect(told.data).toEqual({ note: note.clean, orders: 3, open: true })
          }
          expect(row.lastError?.length ?? 0).toBeLessThanOrEqual(LAST_ERROR_MAX)
        },
      ),
      { numRuns: 60, interruptAfterTimeLimit: 20_000 },
    )
  }, 60_000)
})

// ─── A channel that misbehaves ──────────────────────────────────────────────────────────────────────────────────────

describe('AC-19: an adapter that breaks its promise never ends the producer’s run', () => {
  const notifying = (notify: NotificationsAdapter['notify']) => ({
    ...pushChannel('acme').adapter,
    notify,
  })
  const cases: Array<[string, NotificationsAdapter, RegExp]> = [
    [
      'throws',
      notifying(() => {
        throw new Error('no route to acme')
      }),
      /no route to acme/,
    ],
    ['rejects', notifying(() => Promise.reject(new Error('acme said no'))), /acme said no/],
    ['never settles', notifying(() => new Promise(() => undefined)), /time/i],
    [
      'is the placeholder of a slot whose secret is missing',
      createNotConfiguredAdapter('notifications' as never, 'acme', [
        'token',
      ]) as NotificationsAdapter,
      /not configured/,
    ],
  ]

  it.each(cases)(
    'AC-19: when the push adapter %s, the raise resolves with the notification pending and the reason kept, and the address is still mailed',
    async (_what, adapter, reason) => {
      const push = { ...pushChannel(), adapter }
      const mail = mailChannel()
      const notifier = bench.notifier({
        push,
        mail: { channel: mail, to: [A] },
        clock: clockAt(START),
        channelTimeoutMs: 100,
      })
      const key = `broken${cases.findIndex((c) => c[1] === adapter)}`

      const report = await notifier.raise(fault(key))
      const row = await onlyRow(bench.raw, key)

      expect(report).toMatchObject({ status: 'pending', attempts: 1 })
      expect(report?.lastError).toMatch(reason)
      expect(row.lastError).toBe(report?.lastError)
      expect(row.channels).toEqual({ acme: 'pending', [`email:${A}`]: 'delivered' })
      expect(mail.sent.map((m) => m.to)).toEqual([A])
    },
  )
})

// ─── Without a database ─────────────────────────────────────────────────────────────────────────────────────────────

describe('AC-13: without a database the notifier tells its channels itself', () => {
  /** A notifier with no store, its waits recorded instead of slept through. */
  function direct(push = pushChannel('webhook'), mail = mailChannel()) {
    const waits: number[] = []
    const notifier = createNotifier({
      adapter: push.adapter,
      email: { adapter: mail.adapter, to: [A] },
      storeInfo: STORE_INFO,
      logger: createLogger({ pretty: false, level: 'silent' }),
      now: () => START,
      sleep: async (ms: number) => {
        // A bound on a channel (15 s) may wait here too: it is over once the channel has answered.
        if (ms <= 5_000) waits.push(ms)
        else await new Promise((resolve) => setTimeout(resolve, 1_000))
      },
    })
    return { notifier, push, mail, waits }
  }

  // Kills: an alert dropped, or deduplicated against nothing, because the database is down with the store.
  it('AC-13: every raise is sent, marked as not recorded; a resolve answers null and sends nothing; nothing is ever due', async () => {
    const { notifier, push, mail } = direct()

    const first = await notifier.raise(fault('direct', { data: { check: 'store' } }))
    const second = await notifier.raise(fault('direct', { data: { check: 'store' } }))
    const resolved = await notifier.resolve('direct', RECOVERED)
    const due = await notifier.deliverDue()

    expect([first?.status, second?.status, resolved, due]).toEqual([
      'delivered',
      'delivered',
      null,
      [],
    ])
    expect(push.received.map((d) => [d.notification.state, d.notification.data])).toEqual([
      ['firing', { check: 'store', recorded: false }],
      ['firing', { check: 'store', recorded: false }],
    ])
    expect(push.received[0]!.notification.id).not.toBe(push.received[1]!.notification.id)
    expect(mail.sent).toHaveLength(push.received.length)
  })

  it('AC-13: for any answers each channel is tried until it takes or refuses, at most three times, 1 s and then 4 s apart, and the raise answers delivered only when all took it', async () => {
    const answers = fc.array(fc.constantFrom('take', 'refuse', 'fail'), {
      minLength: 3,
      maxLength: 3,
    }) as fc.Arbitrary<Array<'take' | 'refuse' | 'fail'>>
    const triesOf = (script: string[]) => {
      const settledAt = script.findIndex((a) => a !== 'fail')
      return settledAt === -1 ? 3 : settledAt + 1
    }
    await fc.assert(
      fc.asyncProperty(answers, answers, async (toPush, toMail) => {
        const { notifier, push, mail, waits } = direct()
        push.answer = () => toPush[push.received.length - 1]!
        mail.answer = () => toMail[mail.sent.length - 1]!

        const report = await notifier.raise(fault('direct-retry'))

        const tries = { push: triesOf(toPush), mail: triesOf(toMail) }
        expect({ push: push.received.length, mail: mail.sent.length }).toEqual(tries)
        expect(new Set(push.received.map((d) => d.notification.id)).size).toBe(1)
        expect(waits).toEqual([1_000, 4_000].slice(0, Math.max(tries.push, tries.mail) - 1))
        const taken = toPush[tries.push - 1] === 'take' && toMail[tries.mail - 1] === 'take'
        expect(report?.status).toBe(taken ? 'delivered' : 'failed')
      }),
      { numRuns: 60 },
    )
  })
})
