import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { HeartbeatRun } from '@nymbalhq/types'
import { notificationFor } from './notify.js'

// What a check's result says to the merchant: a check that is ok resolves its own key, and any other result raises it,
// as an outage or as something to look at. Pure: whether it is sent is the notifier's.

/** Each check's statuses, with the severity each raises; null resolves. */
const RESULTS = [
  { check: 'store', status: 'ok', severity: null },
  { check: 'store', status: 'failed', severity: 'critical' },
  { check: 'store', status: 'unrecognised', severity: 'warning' },
  { check: 'card', status: 'ok', severity: null },
  { check: 'card', status: 'provider_unreachable', severity: 'critical' },
  { check: 'card', status: 'key_refused', severity: 'critical' },
  { check: 'card', status: 'failed', severity: 'critical' },
  { check: 'card', status: 'refund_failed', severity: 'critical' },
  { check: 'card', status: 'card_refused', severity: 'warning' },
  { check: 'webhooks', status: 'ok', severity: null },
  { check: 'webhooks', status: 'webhook_silent', severity: 'critical' },
  // The provider could not be asked, which says nothing about money: the card check's failed is the outage.
  { check: 'webhooks', status: 'failed', severity: 'warning' },
] as const

/** The fields of a result that are there only when set. */
const arbSet = fc.record(
  {
    step: fc.constantFrom('health' as const, 'cart' as const, 'order' as const),
    orderNumber: fc.stringMatching(/^NYM-\d{1,6}$/),
    paymentId: fc.stringMatching(/^pi_\w{1,10}$/),
  },
  { requiredKeys: [] },
)

describe('AC-11: what a check’s result raises', () => {
  // Kills: a failure that raises nothing, a recovery said of a check that did not pass, a card that needs attention
  // paged as an outage, orders paid and left pending raised as a warning, and a notification with nothing to look up.
  it('AC-11: ok resolves the check’s key; every other status raises it once at its severity, with the detail as the summary and each set field in data', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...RESULTS),
        fc.string({ minLength: 1, maxLength: 200 }),
        arbSet,
        ({ check, status, severity }, detail, set) => {
          const run: HeartbeatRun = {
            check,
            status,
            detail,
            startedAt: '2026-07-14T10:00:00.000Z',
            durationMs: 12,
            ...set,
          }

          const said = notificationFor(run)

          expect(said).toMatchObject({
            key: `heartbeat.${check}`,
            source: 'heartbeat',
            summary: detail,
          })
          expect(said.title.trim().length).toBeGreaterThan(0)
          expect(said.title.length).toBeLessThanOrEqual(120)
          expect('resolve' in said && said.resolve).toBe(severity === null)
          expect('severity' in said ? { severity: said.severity, data: said.data } : null).toEqual(
            severity === null ? null : { severity, data: { check, status, ...set } },
          )
        },
      ),
      { numRuns: 300 },
    )
  })
})

describe('AC-4: the orders a result was raised for', () => {
  // Kills: the check finding the paid orders and the notifier not being given them, so a further one is never told; a
  // check that names no orders raising some.
  it('AC-4: property: a webhook_silent with paid orders raises with them as its subjects, in order; a result of any check without them raises with none', () => {
    const failing = RESULTS.filter((r) => r.severity !== null)
    const arbPaid = fc.uniqueArray(fc.stringMatching(/^[A-Z,"-]{1,4}\d{1,6}$/), {
      minLength: 1,
      maxLength: 12,
    })
    fc.assert(
      fc.property(
        fc.oneof(
          fc.record({
            result: fc.constant({ check: 'webhooks', status: 'webhook_silent' } as const),
            paid: arbPaid,
          }),
          fc.record({ result: fc.constantFrom(...failing), paid: fc.constant(undefined) }),
        ),
        arbSet,
        ({ result: { check, status }, paid }, set) => {
          const said = notificationFor({
            check,
            status,
            detail: 'orders are held',
            startedAt: '2026-07-14T10:00:00.000Z',
            durationMs: 12,
            ...set,
            ...(paid !== undefined && { paid }),
          })

          expect('severity' in said ? said.subjects : 'not raised').toEqual(paid)
        },
      ),
      { numRuns: 300 },
    )
  })
})
