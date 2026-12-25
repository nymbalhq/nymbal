import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { NymbalConfig } from '@nymbalhq/config'
import { createKernel, type Kernel } from '../support/kernel.js'
import {
  eventually,
  fault,
  onlyRow,
  openBench,
  pushChannel,
  START,
  type Bench,
} from '../support/notifications.js'
import { clockAt } from '../support/replica.js'

// The server delivers what another process could not: a cron run writes a notification and leaves; the server's sweep
// finds it on the same database once it is due. The server's clock is the test's, and each tick reads it, so a tick
// that sent nothing is seen by its reading rather than waited out.

describe('AC-15: the server delivers what another process wrote', () => {
  const clock = clockAt(START)
  let ticks = 0
  const server = pushChannel('acme-pager')
  let k: Kernel
  let bench: Bench

  beforeAll(async () => {
    k = await createKernel({
      dialect: 'sqlite',
      configure: (config) =>
        ({
          ...config,
          commerce: { ...config.commerce, notifications: { provider: 'custom', email: [] } },
        }) as NymbalConfig,
      appOptions: {
        adapters: { notifications: server.adapter },
        notificationSweep: {
          intervalMs: 20,
          now: () => {
            ticks += 1
            return clock.now()
          },
        },
      },
    })
    bench = await openBench({ dialect: 'sqlite', target: k.target })
  }, 60_000)

  afterAll(async () => {
    await bench?.close()
    await k?.close()
  })

  it('AC-15: a notification a cron run could not deliver is not sent before it is due, and is delivered by a tick once it is', async () => {
    const cron = pushChannel('acme-pager')
    cron.answer = () => 'fail'
    const raised = await bench.notifier({ push: cron, clock }).raise(fault('from-cron'))
    const pending = await onlyRow(bench.raw, 'from-cron')
    const due = new Date(pending.nextAttemptAt!)

    clock.set(new Date(due.getTime() - 1))
    const from = ticks
    await eventually(() => ticks >= from + 5, 'five more readings of the clock by the sweep')
    const early = server.received.length
    clock.set(due)
    await eventually(
      async () => (await onlyRow(bench.raw, 'from-cron')).status !== 'pending',
      'the notification settled',
    )

    expect(pending).toMatchObject({ status: 'pending', attempts: 1 })
    expect(early).toBe(0)
    expect(server.received.map((d) => d.notification.id)).toEqual([raised!.id])
    expect(await onlyRow(bench.raw, 'from-cron')).toMatchObject({
      status: 'delivered',
      attempts: pending.attempts + 1,
      deliveredAt: due.toISOString(),
    })
  })
})
