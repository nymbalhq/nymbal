import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { NymbalConfig } from '@nymbalhq/config'
import {
  ConfigError,
  EVT_CATEGORY_CREATED,
  type HealthReport,
  type NotificationsAdapter,
} from '@nymbalhq/types'
import {
  NOTIFICATIONS_SECRET_ENV,
  pushOf,
  signatureOf,
  startNotificationReceiver,
  type NotificationReceiver,
} from '../../../../tests/support/notification-receiver.js'
import { createKernel, type Kernel } from '../support/kernel.js'
import { fault, pushChannel, RECOVERED } from '../support/notifications.js'
import { eventRows, failPublishFor, firstTried, maxSeq } from '../support/outbox.js'
import { openRaw } from '../support/raw.js'
import { recordingLogger } from '../support/stuck-proposals.js'

// The notifications slot in the kernel: wired to the provider the config names, reported with that provider's own
// capabilities, refused at boot when a webhook could reach nobody or could not be signed, and no reason to keep a
// poison event alive while it is down, since no event delivery goes through it.

const SECRET = 'whsec_notifications_slot'

const kernels: Kernel[] = []
const receivers: NotificationReceiver[] = []
afterEach(async () => {
  for (const k of kernels.splice(0)) await k.close()
  for (const r of receivers.splice(0)) await r.close()
  vi.unstubAllEnvs()
})

async function receiver(): Promise<NotificationReceiver> {
  const r = await startNotificationReceiver()
  receivers.push(r)
  return r
}

/** A kernel with `commerce.notifications` set to `block` (left as the schema gives it when absent). */
async function kernel(
  block?: Record<string, unknown>,
  appOptions: Parameters<typeof createKernel>[0]['appOptions'] = {},
  logger?: Kernel['logger'],
): Promise<Kernel> {
  const k = await createKernel({
    dialect: 'sqlite',
    configure: (config) =>
      ({
        ...config,
        commerce: {
          ...config.commerce,
          ...(block !== undefined && { notifications: { email: [], ...block } }),
        },
      }) as NymbalConfig,
    appOptions,
    ...(logger !== undefined && { logger }),
  })
  kernels.push(k)
  return k
}

/** What createApp refused with; fails when it started. */
async function refusal(block: Record<string, unknown>): Promise<unknown> {
  return kernel(block).then(
    () => null,
    (error: unknown) => error,
  )
}

describe('AC-2: the kernel wires the notifications slot', () => {
  // Kills: a native provider that answers delivered and writes nothing where anyone could read it.
  it('AC-2: a config with no block boots on native, reported with that adapter’s own capabilities, and a raise is delivered as one warning in the store’s log', async () => {
    const logger = recordingLogger()
    const k = await kernel(undefined, {}, logger)
    const before = logger.problems.length

    const reported = k.app.capabilities().notifications
    const raised = await k.app.notifier.raise(fault('booted'))
    const told = logger.problems.slice(before)

    expect(reported).toEqual({
      provider: 'native',
      capabilities: k.app.adapters.notifications.capabilities(),
    })
    expect(reported.capabilities).toContain('push')
    expect(raised).toMatchObject({ key: 'booted', state: 'firing', status: 'delivered' })
    expect(told).toEqual([
      expect.stringMatching(/"key":"booted".* notification firing booted: The store check failed$/),
    ])
  })

  it('AC-2: a custom provider is the injected adapter: it is the one pushed to, and the report carries its own capabilities', async () => {
    const push = pushChannel('acme-pager')
    push.adapter.capabilities = () => ['push', 'acme-escalates']
    const k = await kernel({ provider: 'custom' }, { adapters: { notifications: push.adapter } })

    const raised = await k.app.notifier.raise(fault('injected'))
    await k.app.notifier.resolve('injected', RECOVERED)

    expect(push.received.map((d) => [d.notification.key, d.notification.state])).toEqual([
      ['injected', 'firing'],
      ['injected', 'resolved'],
    ])
    expect(push.received[0]!.notification.id).toBe(raised?.id)
    expect(push.received[0]!.store.name).toBe(k.config.store.name)
    expect(k.app.capabilities().notifications).toEqual({
      provider: 'custom',
      capabilities: ['push', 'acme-escalates'],
    })
  })

  // Kills: a webhook with nowhere to send, or nothing to sign with, that boots and tells nobody.
  it('AC-2: webhook with no url, or with no secret in the config or the environment, refuses to boot naming what is missing; with the secret in either place it boots and signs with it', async () => {
    vi.stubEnv(NOTIFICATIONS_SECRET_ENV, undefined as unknown as string)
    const { url, requests } = await receiver()

    const noUrl = await refusal({ provider: 'webhook', config: { secret: SECRET } })
    const noSecret = await refusal({ provider: 'webhook', config: { url } })

    expect([noUrl, noSecret].map((e) => e instanceof ConfigError)).toEqual([true, true])
    expect((noUrl as Error).message).toContain('commerce.notifications.config.url')
    expect((noSecret as Error).message).toContain('commerce.notifications.config.secret')

    const inConfig = await kernel({ provider: 'webhook', config: { url, secret: SECRET } })
    await inConfig.app.notifier.raise(fault('from-config'))
    vi.stubEnv(NOTIFICATIONS_SECRET_ENV, 'whsec_from_the_environment')
    const inEnv = await kernel({ provider: 'webhook', config: { url } })
    await inEnv.app.notifier.raise(fault('from-env'))

    expect(requests.map((r) => pushOf(r).notification.key)).toEqual(['from-config', 'from-env'])
    expect(signatureOf(requests[0]!, SECRET).valid).toBe(true)
    expect(signatureOf(requests[1]!, 'whsec_from_the_environment').valid).toBe(true)
  }, 60_000)
})

describe('AC-18: a notifications provider that is down is no outage of the store', () => {
  const MAX_ATTEMPTS = 3

  /** A notifications adapter whose health check answers `status`. */
  function reporting(status: HealthReport['status']): NotificationsAdapter {
    return {
      ...pushChannel('acme-pager').adapter,
      healthCheck: async () => ({ status, detail: `acme-pager is ${status}` }),
    }
  }

  /** How many times an event that always fails was handed to the bus before no drain took it up again, and its row. */
  async function poisonOn(adapter: NotificationsAdapter) {
    const k = await kernel(
      { provider: 'custom' },
      { adapters: { notifications: adapter }, relay: { maxAttempts: MAX_ATTEMPTS } },
    )
    const raw = openRaw(k.dialect, k.target)
    const failing = failPublishFor(k.eventBus, [EVT_CATEGORY_CREATED])
    const before = await maxSeq(raw)
    await k.services.category.create({ slug: `poison-${randomUUID()}`, name: 'Poison' })
    await firstTried(raw, 'seq > ? AND type = ?', [before, EVT_CATEGORY_CREATED])
    for (let drain = 0; drain < MAX_ATTEMPTS * 2; drain += 1) await k.app.relay.drain()
    const [row] = await eventRows(raw, 'seq > ? AND type = ?', [before, EVT_CATEGORY_CREATED])
    failing.restore()
    return { attempts: row!.attempts, dead: row!.deadAt != null, tried: failing.rejected.length }
  }

  it('AC-18: an event whose delivery always fails is dead after maxAttempts while the notifications adapter reports down, exactly as while it is healthy', async () => {
    const down = await poisonOn(reporting('down'))
    const healthy = await poisonOn(reporting('healthy'))

    expect(down).toEqual(healthy)
    expect(down).toEqual({ attempts: MAX_ATTEMPTS, dead: true, tried: MAX_ATTEMPTS })
  }, 60_000)
})
