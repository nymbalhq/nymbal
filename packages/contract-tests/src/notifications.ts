import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { Notification, NotificationDelivery, NotificationsAdapter } from '@nymbalhq/types'
import { BOUND_MS, CASE_MS, settle, using, type Build } from './common.js'

// What the kernel's notifier takes from a notifications provider without question: an answer for every push, whatever
// it holds, and never a rejection; and an answer it can act on, since one that says both "delivered" and "try again"
// would have the merchant told twice. The health check is asked often and by anyone, so it answers fast. The suite
// pushes for real through the adapter it is given: point it at a stand-in or a test channel.

export interface NotificationsContractOptions {
  /** How long one push, or the health check, may take to answer (6 s by default). */
  timeoutMs?: number
}

/** Text as a producer may write it: any script, quotes and braces, up to the kernel's bound, or empty. */
const arbText = (maxLength: number) => fc.string({ unit: 'grapheme', maxLength })

const arbNotification: fc.Arbitrary<Notification> = fc.record({
  id: fc.uuid(),
  key: fc.stringMatching(/^[a-z]{1,12}\.[a-z]{1,12}$/),
  state: fc.constantFrom<Notification['state']>('firing', 'resolved'),
  severity: fc.constantFrom<Notification['severity']>('info', 'warning', 'critical'),
  title: arbText(60),
  summary: arbText(400),
  source: fc.constantFrom('heartbeat', 'contract-suite'),
  occurredAt: fc
    .date({
      min: new Date('2026-01-01T00:00:00.000Z'),
      max: new Date('2035-01-01T00:00:00.000Z'),
      noInvalidDate: true,
    })
    .map((at) => at.toISOString()),
  data: fc.dictionary(
    fc.stringMatching(/^[a-z][a-zA-Z]{0,11}$/),
    fc.oneof(arbText(40), fc.integer(), fc.boolean()),
    { maxKeys: 5 },
  ),
})

const arbDelivery: fc.Arbitrary<NotificationDelivery> = fc.record({
  notification: arbNotification,
  store: fc.record(
    { name: arbText(30), url: fc.constant('https://shop.example') },
    { requiredKeys: ['name'] },
  ),
})

export function runNotificationsContract(
  name: string,
  build: Build<NotificationsAdapter>,
  options: NotificationsContractOptions = {},
): void {
  const bound = options.timeoutMs ?? BOUND_MS

  describe(`NotificationsAdapter contract: ${name}`, () => {
    it(
      "kind: the adapter's kind is notifications and its capabilities hold push",
      () =>
        using(build, async (adapter) => {
          expect({ kind: adapter.kind, push: adapter.capabilities().includes('push') }).toEqual({
            kind: 'notifications',
            push: true,
          })
        }),
      CASE_MS,
    )

    it(
      'notify: property: any notification, firing or resolved, is answered, never rejected, and one that was delivered is not to be tried again',
      () =>
        using(build, (adapter) =>
          fc.assert(
            fc.asyncProperty(arbDelivery, async (delivery) => {
              const outcome = await settle(() => adapter.notify(delivery), bound)
              expect(outcome.state, `notify() within ${bound} ms`).toBe('resolved')
              const result = outcome.state === 'resolved' ? outcome.value : undefined
              expect([typeof result?.delivered, typeof result?.retryable]).toEqual([
                'boolean',
                'boolean',
              ])
              expect(result?.delivered === true && result.retryable).toBe(false)
            }),
            { numRuns: 20, interruptAfterTimeLimit: CASE_MS - 2 * bound },
          ),
        ),
      CASE_MS,
    )

    it(
      'health: healthCheck() resolves healthy or degraded within the bound',
      () =>
        using(build, async (adapter) => {
          const health = await settle(() => adapter.healthCheck(), bound)
          expect(health.state, `healthCheck() within ${bound} ms`).toBe('resolved')
          expect(['healthy', 'degraded']).toContain(
            health.state === 'resolved' ? health.value.status : undefined,
          )
        }),
      CASE_MS,
    )
  })
}
