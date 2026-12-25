import { randomUUID } from 'node:crypto'
import fc from 'fast-check'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { NymbalConfig } from '@nymbalhq/config'
import { renderEmailTemplate, type NotificationSeverity } from '@nymbalhq/types'
import {
  accountSession,
  adminSession,
  IDEMPOTENCY_KEY,
  rowsOf,
  type AdminSession,
  type Answer as Answered,
} from '../support/audit.js'
import { serveKernel, type ServedKernel } from '../support/http.js'
import { createKernel, seedVariant, type Kernel, type Seeded } from '../support/kernel.js'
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
  type Bench,
} from '../support/notifications.js'
import { addLine } from '../support/promotions.js'
import { openRaw, writeRaw, type RawReader } from '../support/raw.js'
import { clockAt } from '../support/replica.js'
import { primedShopper } from '../support/security.js'
import { shopper } from '../support/shopper.js'

// The merchant's test notification: one send to each channel a real one would go to, straight away, and what each
// answered. It is no alert: nothing is written, no key fires or resolves, and while a receiver holds it the store goes
// on taking orders. A store with an injected push provider and two addresses, over HTTP, each channel answering as the
// test says.

const TEST = '/api/admin/notifications/test'
const OWNER = 'owner@shop.example'
const OPS = 'ops@shop.example'
const PUSH = 'ops-chat'

interface ChannelAnswer {
  channel: string
  delivered: boolean
  detail?: string
}

const push = pushChannel(PUSH)
const mail = mailChannel()
let k: Kernel
let served: ServedKernel
let raw: RawReader
let admin: AdminSession
let variant: Seeded

beforeAll(async () => {
  k = await createKernel({
    dialect: 'sqlite',
    configure: (config) =>
      ({
        ...config,
        commerce: {
          ...config.commerce,
          email: { provider: 'custom' },
          notifications: { provider: 'custom', email: [OWNER, OPS] },
        },
      }) as NymbalConfig,
    appOptions: { adapters: { notifications: push.adapter, email: mail.adapter } },
  })
  served = await serveKernel(k)
  raw = openRaw(k.dialect, k.target)
  admin = await adminSession(k, served.baseUrl)
  variant = await seedVariant(k, 20)
}, 60_000)
afterAll(async () => {
  await served?.stop()
})

beforeEach(async () => {
  push.answer = () => 'take'
  mail.answer = () => 'take'
  push.received.splice(0)
  mail.sent.splice(0)
  await writeRaw(k, 'DELETE FROM notifications')
})

/** One press of the button: the admin's own request, under a key of its own. */
const press = (): Promise<Answered<{ channels: ChannelAnswer[] }>> =>
  admin.send('POST', TEST, undefined, { [IDEMPOTENCY_KEY]: randomUUID() })

/** The answer's channels by name; fails unless it is a 200 naming each once. */
function channelsOf(res: Answered<{ channels: ChannelAnswer[] }>): Record<string, ChannelAnswer> {
  expect(res.status, `POST ${TEST}: ${JSON.stringify(res.body)}`).toBe(200)
  const { channels } = res.body.data!
  const named = Object.fromEntries(channels.map((c) => [c.channel, c]))
  expect(Object.keys(named)).toHaveLength(channels.length)
  return named
}

describe('AC-5: a test notification goes once to every channel, and the answer says which took it', () => {
  // Kills: a channel left out or sent twice, a test that reads as a real alert, a send nobody can trace.
  it('AC-5: with every channel up, the push provider gets one firing info notification under the test’s own key, each address one mail of it, the answer lists the three delivered, and the audit trail holds the one command', async () => {
    const res = await press()

    const channels = channelsOf(res)
    const title = `Test notification from ${k.config.store.name}`
    expect(
      push.received.map(({ notification: n }) => [n.key, n.state, n.severity, n.title]),
    ).toEqual([['notifications.test', 'firing', 'info', title]])
    expect(mail.sent.map((m) => m.to).sort()).toEqual([OPS, OWNER])
    for (const sent of mail.sent) {
      expect(renderEmailTemplate(sent.template, sent.vars).subject).toContain(title)
    }
    expect(Object.values(channels).map((c) => [c.channel, c.delivered])).toHaveLength(
      push.received.length + mail.sent.length,
    )
    expect(channels).toMatchObject({
      [PUSH]: { delivered: true },
      [`email:${OWNER}`]: { delivered: true },
      [`email:${OPS}`]: { delivered: true },
    })
    const audited = await rowsOf(raw, res.correlationId)
    expect(audited.map((r) => [r.command, r.outcome, r.actorId])).toEqual([
      ['notification.test', 'applied', admin.userId],
    ])
  })

  // Kills: a send with no Idempotency-Key (any caller but the admin's own UI) that leaves no trace in the audit trail.
  it('AC-5: sent without an idempotency key, the test still goes to the three channels and the audit trail holds the one command', async () => {
    const res: Answered<{ channels: ChannelAnswer[] }> = await admin.send('POST', TEST)

    expect(Object.values(channelsOf(res)).filter((c) => c.delivered)).toHaveLength(3)
    expect(push.received.length + mail.sent.length).toBe(3)
    const audited = await rowsOf(raw, res.correlationId)
    expect(audited.map((r) => [r.command, r.outcome, r.actorId])).toEqual([
      ['notification.test', 'applied', admin.userId],
    ])
  })

  // Kills: a broken channel failing the request or hiding behind one that works, and a test that retries.
  it('AC-5: when the push provider does not deliver and one address throws, the answer is still 200 with those two not delivered and why, the other delivered, after one attempt each', async () => {
    push.answer = () => 'fail'
    mail.answer = ({ to }) => (to === OWNER ? 'fail' : 'take')

    const channels = channelsOf(await press())

    expect(channels).toEqual({
      [PUSH]: { channel: PUSH, delivered: false, detail: expect.stringContaining('503') },
      [`email:${OWNER}`]: {
        channel: `email:${OWNER}`,
        delivered: false,
        detail: expect.stringContaining('451 try again later'),
      },
      [`email:${OPS}`]: expect.objectContaining({ delivered: true }),
    })
    expect(push.received).toHaveLength(1)
    expect(mail.sent).toHaveLength(2)
  })

  it('AC-5: a visitor is refused 401 and a customer 403, and nothing is sent', async () => {
    const visitor = await shopper(served.baseUrl).call('POST', TEST)
    const customer = await (await accountSession(k, served.baseUrl, 'customer')).send('POST', TEST)

    expect([visitor.status, customer.status]).toEqual([401, 403])
    expect(push.received.length + mail.sent.length).toBe(0)
  })
})

describe('AC-5: a test notification is no alert', () => {
  const KEYS = ['heartbeat.store', 'heartbeat.card', 'notifications.test']
  const SEVERITIES: readonly NotificationSeverity[] = ['info', 'warning', 'critical']
  const history = fc.array(
    fc.record({
      key: fc.constantFrom(...KEYS),
      severity: fc.option(fc.constantFrom(...SEVERITIES), { nil: null }),
    }),
    { maxLength: 6 },
  )
  const answer = fc.constantFrom(...ANSWERS)

  // Kills: the test sent through `raise` (a row, a key left firing, a second press deduplicated), and a test that
  // resolves what is firing or has it told again.
  it('AC-5: property: whatever is firing, and whatever the channels answer, the test is sent, changes no notifications row, and leaves each key as it was: one that fires is not told again, one that does not has nothing to resolve', async () => {
    await fc.assert(
      fc.asyncProperty(history, answer, answer, async (told, toPush, toMail) => {
        await writeRaw(k, 'DELETE FROM notifications')
        push.answer = () => 'take'
        mail.answer = () => 'take'
        /** The highest severity each key was raised at since it was last resolved. */
        const firing = new Map<string, NotificationSeverity>()
        for (const { key, severity } of told) {
          if (severity === null) {
            await k.app.notifier.resolve(key, RECOVERED)
            firing.delete(key)
            continue
          }
          await k.app.notifier.raise(fault(key, { severity }))
          const at = firing.get(key)
          if (at === undefined || SEVERITIES.indexOf(severity) > SEVERITIES.indexOf(at)) {
            firing.set(key, severity)
          }
        }
        const before = await notificationRows(raw)
        push.received.splice(0)
        push.answer = () => toPush
        mail.answer = () => toMail

        const channels = channelsOf(await press())

        expect(channels[PUSH]?.delivered).toBe(toPush === 'take')
        expect(push.received.map((d) => d.notification.key)).toEqual(['notifications.test'])
        expect(await notificationRows(raw)).toEqual(before)
        const again = []
        for (const key of KEYS) {
          const severity = firing.get(key)
          again.push(
            severity === undefined
              ? await k.app.notifier.resolve(key, RECOVERED)
              : await k.app.notifier.raise(fault(key, { severity })),
          )
        }
        expect(again).toEqual(KEYS.map(() => null))
        expect(await notificationRows(raw)).toEqual(before)
      }),
      { numRuns: 15, endOnFailure: true },
    )
  }, 60_000)
})

describe('AC-5: a receiver that hangs', () => {
  // Kills: the send held inside the key's transaction, which on SQLite is the store's one connection.
  it('AC-5: while the push provider holds a keyed test notification open, a shopper’s add to cart completes, and the test answers once the provider does', async () => {
    let release: () => void = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    push.answer = () => held.then(() => 'take' as const)
    const shop = await primedShopper(served.baseUrl)
    let answered = false
    const sending = press().finally(() => {
      answered = true
    })
    try {
      const first = await Promise.race([
        eventually(() => push.received.length === 1, 'the push provider was sent the test').then(
          () => 'sending',
        ),
        sending.then((res) => `answered ${res.status} before anything was sent`),
      ])
      expect(first).toBe('sending')

      const added = await Promise.race([
        addLine(shop, variant, 1).then((res) => res.status),
        new Promise((resolve) =>
          setTimeout(() => resolve('add to cart still waiting after 5 s'), 5_000),
        ),
      ])

      expect(added).toBe(200)
      expect(answered, 'the test had answered').toBe(false)
    } finally {
      release()
      await sending
    }
    expect(channelsOf(await sending)[PUSH]?.delivered).toBe(true)
  }, 30_000)
})

describe('AC-5: the notifier’s own test', () => {
  let bench: Bench
  beforeAll(async () => {
    bench = await openBench()
  }, 60_000)
  afterAll(async () => {
    await bench?.close()
  })

  // Kills: a test to the log where a real alert goes to an address, or to an address no real alert reaches.
  it('AC-5: for each provider and any addresses, the channels tested are those of a raised notification', async () => {
    const compared = []
    for (const provider of ['native', 'webhook']) {
      for (const to of [[], [OWNER], [OWNER, OPS]]) {
        const notifier = bench.notifier({
          push: pushChannel(provider),
          ...(to.length > 0 && { mail: { channel: mailChannel(), to } }),
          clock: clockAt(START),
        })
        const key = `${provider}-${to.length}`
        const tested: ChannelAnswer[] = await notifier.test()
        await notifier.raise(fault(key))
        const { channels } = await onlyRow(bench.raw, key)
        compared.push({
          tested: tested.map((c) => c.channel).sort(),
          raised: Object.keys(channels).sort(),
        })
      }
    }

    expect(compared.map((c) => c.tested)).toEqual(compared.map((c) => c.raised))
  })

  it('AC-5: a provider that never answers is given up on at the bound and reported as not delivered for its time, and the address is still mailed', async () => {
    const silent = pushChannel('webhook')
    silent.answer = () => new Promise(() => undefined)
    const post = mailChannel()
    const notifier = bench.notifier({
      push: silent,
      mail: { channel: post, to: [OWNER] },
      clock: clockAt(START),
      channelTimeoutMs: 100,
    })

    const tested: ChannelAnswer[] = await notifier.test()

    expect(Object.fromEntries(tested.map((c) => [c.channel, c]))).toEqual({
      webhook: { channel: 'webhook', delivered: false, detail: expect.stringMatching(/time/i) },
      [`email:${OWNER}`]: expect.objectContaining({ delivered: true }),
    })
    expect(post.sent.map((m) => m.to)).toEqual([OWNER])
  })
})
