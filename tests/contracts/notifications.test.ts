import fc from 'fast-check'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { runNotificationsContract } from '@nymbalhq/contract-tests'
import {
  createLogger,
  createNativeNotificationsAdapter,
  createWebhookNotificationsAdapter,
  verifyNotificationSignature,
} from '@nymbalhq/platform'
import { ConfigError, type NotificationDelivery, type NotificationsAdapter } from '@nymbalhq/types'
import {
  NOTIFICATIONS_SECRET_ENV,
  RECEIVER_TOKEN,
  signatureOf,
  startNotificationReceiver,
  type NotificationReceiver,
} from '../support/notification-receiver'

// The kernel's own notifications providers on the published suite, and the webhook as its receiver sees it: what is
// posted and how it is signed, and what each answer means for the notifier. The receiver is an HTTP server in this
// process that checks the signature from the raw bytes, as a merchant's would.

const SECRET = 'whsec_notifications_contract'
const logger = createLogger({ pretty: false, level: 'silent' })

let receiver: NotificationReceiver
/** Where a redirect points; nothing may ever reach it. */
let elsewhere: NotificationReceiver

beforeAll(async () => {
  receiver = await startNotificationReceiver()
  elsewhere = await startNotificationReceiver()
})
beforeEach(() => {
  receiver.requests.length = 0
  receiver.answer(200)
})
afterAll(async () => {
  await receiver?.close()
  await elsewhere?.close()
})

/** The webhook provider, initialised with `config` as the kernel hands it over. */
async function webhook(
  config: Record<string, unknown> = {},
  env: NodeJS.ProcessEnv = {},
): Promise<NotificationsAdapter> {
  const adapter: NotificationsAdapter = createWebhookNotificationsAdapter({ logger, env })
  await adapter.initialize({ url: receiver.url, ...config })
  return adapter
}

runNotificationsContract('native', async () => {
  const adapter: NotificationsAdapter = createNativeNotificationsAdapter({ logger })
  await adapter.initialize({})
  return adapter
})
runNotificationsContract('webhook', () => webhook({ secret: SECRET }))

const text = fc.string({ unit: 'grapheme', maxLength: 80 })
const arbDelivery: fc.Arbitrary<NotificationDelivery> = fc.record({
  notification: fc.record({
    id: fc.uuid(),
    key: fc.constantFrom('heartbeat.store', 'heartbeat.card'),
    state: fc.constantFrom('firing' as const, 'resolved' as const),
    severity: fc.constantFrom('info' as const, 'warning' as const, 'critical' as const),
    title: text,
    summary: text,
    source: fc.constant('heartbeat'),
    occurredAt: fc.constant('2026-07-14T10:00:00.000Z'),
    data: fc.dictionary(
      fc.stringMatching(/^[a-z][a-zA-Z]{0,8}$/),
      fc.oneof(text, fc.integer(), fc.boolean()),
      { maxKeys: 4 },
    ),
  }),
  store: fc.constantFrom({ name: 'Shop' }, { name: 'Café “Ünique”', url: 'https://shop.example' }),
})
const delivery: NotificationDelivery = {
  notification: {
    id: '019b4c50-0000-7000-8000-000000000001',
    key: 'heartbeat.store',
    state: 'firing',
    severity: 'critical',
    title: 'The store check failed',
    summary: 'GET /health answered 503',
    source: 'heartbeat',
    occurredAt: '2026-07-14T10:00:00.000Z',
    data: { check: 'store' },
  },
  store: { name: 'Shop' },
}

describe('AC-3: a health check pages nobody', () => {
  it('AC-3: the webhook’s healthCheck answers healthy and sends its receiver nothing, even one that is gone', async () => {
    const gone = await startNotificationReceiver()
    await gone.close()

    const reports = [
      await (await webhook({ secret: SECRET })).healthCheck(),
      await (await webhook({ secret: SECRET, url: gone.url })).healthCheck(),
    ]

    expect(reports.map((r) => r.status)).toEqual(['healthy', 'healthy'])
    expect(receiver.requests).toEqual([])
  })
})

describe('AC-4: a push the receiver can verify', () => {
  // Kills: a signature over other bytes than those sent, a stale or missing time, an id the receiver cannot drop a
  // repeat by, or a body that is not what was given.
  it('AC-4: any notification is one signed POST whose raw body is what was given, and it verifies under the configured secret and no other', async () => {
    const secrets = fc.uniqueArray(fc.string({ minLength: 8, maxLength: 40 }), {
      minLength: 2,
      maxLength: 2,
    })
    await fc.assert(
      fc.asyncProperty(arbDelivery, secrets, async (given, [secret, other]) => {
        receiver.requests.length = 0
        const adapter = await webhook({ secret })

        const result = await adapter.notify(given)

        expect(result).toMatchObject({ delivered: true, retryable: false })
        expect(receiver.requests).toHaveLength(1)
        const [push] = receiver.requests as [(typeof receiver.requests)[number]]
        expect({ method: push.method, path: push.path }).toEqual({
          method: 'POST',
          path: new URL(receiver.url).pathname,
        })
        expect(JSON.parse(push.rawBody)).toEqual({
          notification: given.notification,
          store: given.store,
        })
        expect(push.headers['content-type']).toBe('application/json')
        expect(push.headers['x-nymbal-delivery']).toBe(given.notification.id)
        expect(push.headers['x-nymbal-event']).toBe('notification.raised')
        const { t, valid } = signatureOf(push, secret!)
        expect(valid).toBe(true)
        expect(Math.abs(t - push.at / 1000)).toBeLessThanOrEqual(5)
        expect(signatureOf(push, other!).valid).toBe(false)
      }),
      { numRuns: 60 },
    )
  })

  it('AC-4: the secret is config.secret, and the environment’s only when the config gives none', async () => {
    const env = { [NOTIFICATIONS_SECRET_ENV]: 'whsec_from_the_environment' }

    await (await webhook({ secret: SECRET }, env)).notify(delivery)
    await (await webhook({}, env)).notify(delivery)

    const verifiedBy = receiver.requests.map((push) =>
      [SECRET, env[NOTIFICATIONS_SECRET_ENV]!].filter((s) => signatureOf(push, s).valid),
    )
    expect(verifiedBy).toEqual([[SECRET], [env[NOTIFICATIONS_SECRET_ENV]]])
  })
})

describe('AC-4: the receiver’s check', () => {
  // Kills: a check that accepts a replayed push, a body changed on the way, another secret's signature, or a header
  // it cannot read; or one that refuses a push sent within the tolerance.
  it('AC-4: on any push the receiver got, verifyNotificationSignature holds under the configured secret up to the tolerance either side of its time, and fails under another secret, for one changed body character, just past the tolerance, and for a malformed header', async () => {
    const secrets = fc.uniqueArray(fc.string({ minLength: 8, maxLength: 40 }), {
      minLength: 2,
      maxLength: 2,
    })
    await fc.assert(
      fc.asyncProperty(
        arbDelivery,
        secrets,
        fc.option(fc.integer({ min: 1, max: 900 }), { nil: undefined }),
        fc.nat(),
        async (given, [secret, other], tolerance, at) => {
          receiver.requests.length = 0
          await (await webhook({ secret })).notify(given)
          const [push] = receiver.requests as [(typeof receiver.requests)[number]]
          const header = String(push.headers['x-nymbal-signature'])
          const { t } = signatureOf(push, secret!)
          const body = push.rawBody
          const within = tolerance ?? 300
          const check = (key: string, h: string, raw: string, nowSeconds?: number) =>
            verifyNotificationSignature(key, h, raw, {
              ...(nowSeconds !== undefined && { nowSeconds }),
              ...(tolerance !== undefined && { toleranceSeconds: tolerance }),
            })
          const i = at % body.length
          const changed = `${body.slice(0, i)}${body[i] === 'x' ? 'y' : 'x'}${body.slice(i + 1)}`
          const v1 = header.slice(header.indexOf('v1=') + 3)

          expect({
            sent: check(secret!, header, body),
            earliest: check(secret!, header, body, t - within),
            latest: check(secret!, header, body, t + within),
          }).toEqual({ sent: true, earliest: true, latest: true })
          expect({
            other: check(other!, header, body),
            changed: check(secret!, header, changed),
            before: check(secret!, header, body, t - within - 1),
            after: check(secret!, header, body, t + within + 1),
            malformed: [
              '',
              `v1=${v1}`,
              `t=${t}`,
              `t=${t},v1=${v1.toUpperCase()}`,
              `t=${t},v1=${v1.slice(1)}`,
              `${header},v0=${v1}`,
              ` ${header}`,
            ].map((h) => check(secret!, h, body, t)),
          }).toEqual({
            other: false,
            changed: false,
            before: false,
            after: false,
            malformed: [false, false, false, false, false, false, false],
          })
        },
      ),
      { numRuns: 40 },
    )
  })
})

/** What `outcome` shows of where the push went or what signed it. */
const leaks = (outcome: unknown, to: NotificationReceiver) =>
  [RECEIVER_TOKEN, SECRET, '127.0.0.1', String(to.port), '/hooks'].filter((part) =>
    JSON.stringify(outcome).includes(part),
  )

describe('AC-5: what an answer means', () => {
  // Kills: a refused push retried for ever, an outage given up on, a redirect that carries the push to another host.
  it('AC-5: over every status from 200 to 599, a 2xx is delivered, 408, 429 and 5xx are worth another try, and any other is neither; each is one request, no redirect is followed, and the detail is the status alone', async () => {
    const adapter = await webhook({ secret: SECRET })
    const wrong: unknown[] = []
    for (let status = 200; status < 600; status += 1) {
      receiver.requests.length = 0
      receiver.answer({ status, headers: status < 400 ? { location: elsewhere.url } : {} })

      const result = await adapter.notify(delivery)

      const delivered = status < 300
      const retryable = status === 408 || status === 429 || status >= 500
      const right =
        result.delivered === delivered &&
        result.retryable === retryable &&
        (delivered || result.detail === String(status)) &&
        receiver.requests.length === 1 &&
        leaks(result, receiver).length === 0
      if (!right) wrong.push({ status, result, requests: receiver.requests.length })
    }

    expect(wrong).toEqual([])
    expect(elsewhere.requests).toEqual([])
  }, 60_000)

  it('AC-5: a closed port and a receiver that never answers within timeoutMs are worth another try, told by the error code alone, with no part of the URL or the secret', async () => {
    const gone = await startNotificationReceiver()
    await gone.close()
    receiver.answer('silent')
    const started = Date.now()

    const refused = await (await webhook({ secret: SECRET, url: gone.url })).notify(delivery)
    const hung = await (await webhook({ secret: SECRET, timeoutMs: 200 })).notify(delivery)

    expect(refused).toMatchObject({ delivered: false, retryable: true, detail: 'ECONNREFUSED' })
    expect(hung).toMatchObject({ delivered: false, retryable: true, detail: 'timeout' })
    expect(Date.now() - started).toBeLessThan(5_000)
    expect([...leaks(refused, gone), ...leaks(hung, receiver)]).toEqual([])
  })

  it('AC-5: a timeoutMs of 0 or 10001, and a url that is not http or https, are refused with a ConfigError naming the setting; 1 and 10000 are taken', async () => {
    const outcome = (config: Record<string, unknown>) =>
      webhook({ secret: SECRET, ...config }).then(
        () => 'taken',
        (error: unknown) =>
          error instanceof ConfigError ? error.message : `not a ConfigError: ${String(error)}`,
      )

    expect(await outcome({ timeoutMs: 0 })).toContain('timeoutMs')
    expect(await outcome({ timeoutMs: 10_001 })).toContain('timeoutMs')
    expect(await outcome({ url: 'ftp://ops.example/hook' })).toContain(
      'commerce.notifications.config.url',
    )
    expect([await outcome({ timeoutMs: 1 }), await outcome({ timeoutMs: 10_000 })]).toEqual([
      'taken',
      'taken',
    ])
  })
})
