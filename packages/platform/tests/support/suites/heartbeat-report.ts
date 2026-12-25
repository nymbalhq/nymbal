import fc from 'fast-check'
import { v7 as uuidv7 } from 'uuid'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { NymbalConfig } from '@nymbalhq/config'
import type { HeartbeatReport, HeartbeatRunRow } from '@nymbalhq/types'
import type { CreateAppOptions } from '../../../src/app.js'
import { accountSession, adminSession, type AdminSession } from '../audit-http.js'
import { withHeartbeat } from '../heartbeat.js'
import { serveKernel, type ServedKernel } from '../http.js'
import type { Dialect, Kernel } from '../kernel.js'
import { mailChannel } from '../notifications.js'
import { writeRaw } from '../raw.js'
import { shopper } from '../shopper.js'

// `GET /api/admin/heartbeat` on one dialect: what the heartbeat recorded and what the store told its merchant, as an
// admin reads them. Rows are written on a connection of the test's own, in an order unlike the order of their ids, and
// the answer is compared with the same rows sorted and cut here.

const REPORT = '/api/admin/heartbeat'
const RUNS_MAX = 100
const NOTIFICATIONS_MAX = 50
const ADDRESSES = ['owner@shop.example', 'ops@shop.example']

export interface HeartbeatReportOptions {
  /** A kernel on a database of its own. */
  open(options: {
    configure: (config: NymbalConfig) => NymbalConfig
    appOptions?: Pick<CreateAppOptions, 'adapters'>
  }): Promise<Kernel>
  propertyRuns: number
}

/** A run as the test writes it: any check and any status, one this version does not know included. */
interface SeededRun {
  id: string
  check: string
  status: string
  detail: string
  startedAt: string
  durationMs: number
  step?: string | undefined
  orderNumber?: string | undefined
  paymentId?: string | undefined
  refund?: string | undefined
  unsettled?: readonly string[] | undefined
}

interface ChannelStanding {
  channel: string
  state: 'pending' | 'delivered' | 'refused'
}

/** A notification as the answer lists it. */
interface ListedNotification {
  id: string
  key: string
  state: 'firing' | 'resolved'
  severity: 'info' | 'warning' | 'critical'
  title: string
  summary: string
  occurredAt: string
  status: 'pending' | 'delivered' | 'failed' | 'superseded'
  attempts: number
  lastError: string | null
  channels: ChannelStanding[]
}

interface StoredNotification extends ListedNotification {
  createdAt: string
}

const START = Date.parse('2026-07-14T10:00:00.000Z')
const minutes = (n: number) => new Date(START + n * 60_000).toISOString()

/** `rows` with an id each: v7 ids in the order of `rank`, so neither the array's order nor the insert's gives them. */
function withIds<T extends { rank: number }>(rows: readonly T[]): Array<T & { id: string }> {
  const ids = rows.map(() => uuidv7()).sort()
  const byRank = rows.map((_, i) => i).sort((a, b) => rows[a]!.rank - rows[b]!.rank || a - b)
  const idOf = new Map(byRank.map((row, place) => [row, ids[place]!]))
  return rows.map((row, i) => ({ ...row, id: idOf.get(i)! }))
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/** By `at`, then by id, the newest first. */
function newestFirst<T extends { id: string }>(rows: readonly T[], at: (row: T) => string): T[] {
  return [...rows].sort((a, b) => compare(at(b), at(a)) || compare(b.id, a.id))
}

const maybe = <T>(value: fc.Arbitrary<T>) => fc.option(value, { nil: undefined, freq: 2 })

/** Few distinct times, so many rows share one. */
const timeOf = fc.nat({ max: 11 }).map(minutes)

const runSpec = fc.record({
  rank: fc.nat(),
  check: fc.constantFrom('store', 'card', 'stock'),
  status: fc.constantFrom('ok', 'ok', 'failed', 'card_refused', 'refund_failed', 'not_seen_before'),
  startedAt: timeOf,
  durationMs: fc.nat({ max: 90_000 }),
  step: maybe(fc.constantFrom('health', 'checkout')),
  orderNumber: maybe(fc.nat({ max: 9999 }).map((n) => `NYM-${n}`)),
  paymentId: maybe(fc.nat({ max: 9999 }).map((n) => `pi_${n}`)),
  refund: maybe(fc.constantFrom('succeeded', 'pending')),
  unsettled: maybe(fc.constant(['NYM-1', 'NYM-2'])),
})

const channelState = fc.constantFrom<ChannelStanding['state']>('pending', 'delivered', 'refused')
const notificationSpec = fc.record({
  rank: fc.nat(),
  key: fc.constantFrom('heartbeat.store', 'heartbeat.card'),
  state: fc.constantFrom<'firing' | 'resolved'>('firing', 'resolved'),
  severity: fc.constantFrom<'info' | 'warning' | 'critical'>('info', 'warning', 'critical'),
  createdAt: timeOf,
  occurredAt: timeOf,
  status: fc.constantFrom<ListedNotification['status']>(
    'pending',
    'delivered',
    'failed',
    'superseded',
  ),
  attempts: fc.integer({ min: 1, max: 6 }),
  lastError: fc.option(fc.constantFrom('webhook: 503', 'webhook: timeout'), { nil: null }),
  channels: fc.dictionary(
    fc.constantFrom('native', 'webhook', `email:${ADDRESSES[0]}`),
    channelState,
    { minKeys: 1, maxKeys: 3 },
  ),
})

/** A few rows, or enough of them to pass `max`, the most the answer holds. */
const around = <T>(spec: fc.Arbitrary<T>, max: number, most: number) =>
  fc.oneof(
    fc.array(spec, { maxLength: 6 }),
    fc.array(spec, { minLength: max - 5, maxLength: most, size: 'max' }),
  )

const seededRuns = around(runSpec, RUNS_MAX, 120).map((specs) =>
  withIds(specs).map(({ rank: _rank, ...run }, i) => ({ ...run, detail: `run ${i}` })),
)

const seededNotifications = around(notificationSpec, NOTIFICATIONS_MAX, 60).map((specs) =>
  withIds(specs).map(
    ({ rank: _rank, channels, ...row }, i): StoredNotification => ({
      ...row,
      title: `title ${i}`,
      summary: `summary ${i}`,
      channels: Object.entries(channels).map(([channel, state]) => ({ channel, state })),
    }),
  ),
)

/** One INSERT of every row; a value of `undefined` is null. */
async function insert(k: Kernel, table: string, rows: Array<Record<string, unknown>>) {
  if (rows.length === 0) return
  const columns = Object.keys(rows[0]!)
  const one = `(${columns.map(() => '?').join(', ')})`
  await writeRaw(
    k,
    `INSERT INTO ${table} (${columns.join(', ')}) VALUES ${rows.map(() => one).join(', ')}`,
    rows.flatMap((row) => columns.map((column) => row[column] ?? null)),
  )
}

async function recordRuns(k: Kernel, runs: readonly SeededRun[]): Promise<void> {
  await insert(
    k,
    'heartbeat_runs',
    runs.map((run) => ({
      id: run.id,
      check_name: run.check,
      status: run.status,
      step: run.step,
      detail: run.detail,
      started_at: run.startedAt,
      duration_ms: run.durationMs,
      order_number: run.orderNumber,
      payment_id: run.paymentId,
      refund: run.refund,
      unsettled: run.unsettled === undefined ? null : JSON.stringify(run.unsettled),
    })),
  )
}

async function recordNotifications(k: Kernel, rows: readonly StoredNotification[]): Promise<void> {
  await insert(
    k,
    'notifications',
    rows.map((row) => ({
      id: row.id,
      key: row.key,
      state: row.state,
      severity: row.severity,
      title: row.title,
      summary: row.summary,
      source: 'heartbeat',
      occurred_at: row.occurredAt,
      created_at: row.createdAt,
      status: row.status,
      channels: JSON.stringify(Object.fromEntries(row.channels.map((c) => [c.channel, c.state]))),
      attempts: row.attempts,
      // Never due, so the server's own sweep leaves a pending row as it was written.
      next_attempt_at: row.status === 'pending' ? '2099-01-01T00:00:00.000Z' : null,
      last_error: row.lastError,
    })),
  )
}

/** A run as JSON answers it: a field it does not have is absent. */
const asAnswered = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

const byChannel = (row: ListedNotification): ListedNotification => ({
  ...row,
  channels: [...row.channels].sort((a, b) => compare(a.channel, b.channel)),
})

export function heartbeatReportSuite(dialect: Dialect, options: HeartbeatReportOptions): void {
  describe(`the heartbeat report an admin reads (${dialect})`, () => {
    const served: ServedKernel[] = []
    let on: ServedKernel
    let admin: AdminSession

    beforeAll(async () => {
      const heartbeatOn = withHeartbeat()
      const k = await options.open({
        configure: (config) => {
          const base = heartbeatOn(config)
          return {
            ...base,
            commerce: {
              ...base.commerce,
              email: { provider: 'custom' },
              notifications: { provider: 'native', email: [...ADDRESSES] },
            },
          } as NymbalConfig
        },
        appOptions: { adapters: { email: mailChannel().adapter } },
      })
      on = await serveKernel(k)
      served.push(on)
      admin = await adminSession(k, on.baseUrl)
    }, 60_000)
    afterAll(async () => {
      for (const s of served.splice(0)) await s.stop()
    })

    async function report(as: AdminSession = admin): Promise<HeartbeatReport> {
      const res = await as.send<HeartbeatReport>('GET', REPORT)
      expect(res.status, `GET ${REPORT}: ${JSON.stringify(res.body)}`).toBe(200)
      return res.body.data!
    }

    async function forget(k: Kernel): Promise<void> {
      await writeRaw(k, 'DELETE FROM heartbeat_runs')
      await writeRaw(k, 'DELETE FROM notifications')
    }

    // Kills: runs of one time in an order of the database's choosing, a run past the hundredth, a failed run counted
    // as the last pass, a check's oldest run shown as its last, a field dropped on the way out.
    it(`AC-1: property: the runs are the newest 100 as recorded, each check is there once with its newest run and its newest ok, and the notifications are the newest 50 with how each channel stands (${dialect})`, async () => {
      await fc.assert(
        fc.asyncProperty(seededRuns, seededNotifications, async (runs, notifications) => {
          await forget(on.kernel)
          await recordRuns(on.kernel, runs)
          await recordNotifications(on.kernel, notifications)

          const answer = await report()

          const ordered = newestFirst<SeededRun>(runs, (r) => r.startedAt)
          expect(answer.runs).toEqual(asAnswered(ordered.slice(0, RUNS_MAX)))
          const names = [...new Set(runs.map((r) => r.check))].sort()
          expect(answer.checks).toEqual(
            asAnswered(
              names.map((check) => {
                const own = ordered.filter((r) => r.check === check)
                return {
                  check,
                  last: own[0],
                  lastOkAt: own.find((r) => r.status === 'ok')?.startedAt ?? null,
                }
              }),
            ),
          )
          expect(answer.notifications.map(byChannel)).toEqual(
            newestFirst(notifications, (n) => n.createdAt)
              .slice(0, NOTIFICATIONS_MAX)
              .map(({ createdAt: _createdAt, ...row }) => byChannel(row)),
          )
        }),
        { numRuns: options.propertyRuns, endOnFailure: true },
      )
    }, 120_000)

    // Kills: the checks read off the hundred runs the page lists, so a check that last passed, or last ran, before
    // them reads as never having done so.
    it(`AC-1: a check whose last pass, or whose only run, is older than the newest 100 runs still says when that was (${dialect})`, async () => {
      const run = (check: string, status: string, at: number): SeededRun => ({
        id: uuidv7(),
        check,
        status,
        detail: `${check} ${status} at ${at}`,
        startedAt: minutes(at),
        durationMs: 1,
      })
      const card = run('card', 'ok', 0)
      const pass = run('store', 'ok', 1)
      const failures = Array.from({ length: RUNS_MAX + 1 }, (_, i) => run('store', 'failed', 2 + i))
      await forget(on.kernel)
      await recordRuns(on.kernel, [card, pass, ...failures])

      const answer = await report()

      expect(answer.runs.map((r: HeartbeatRunRow) => r.id)).toEqual(
        failures
          .slice(1)
          .reverse()
          .map((r) => r.id),
      )
      expect(answer.checks).toEqual([
        { check: 'card', last: card, lastOkAt: card.startedAt },
        { check: 'store', last: failures.at(-1), lastOkAt: pass.startedAt },
      ])
    })

    // Kills: an address the store cannot mail listed as a channel, a heartbeat turned off hiding what it recorded, and
    // an `enabled` read from the runs instead of the config.
    it(`AC-1: enabled is features.heartbeat and the channels are the configured provider and the addresses the store can mail, whatever is recorded (${dialect})`, async () => {
      const off = await serveKernel(
        await options.open({
          configure: (config) =>
            ({
              ...config,
              commerce: {
                ...config.commerce,
                notifications: {
                  provider: 'webhook',
                  config: { url: 'https://hooks.shop.example/nymbal', secret: 'whsec_report' },
                  email: [...ADDRESSES],
                },
              },
            }) as NymbalConfig,
        }),
      )
      served.push(off)
      const run: SeededRun = {
        id: uuidv7(),
        check: 'store',
        status: 'ok',
        detail: 'recorded before the heartbeat was turned off',
        startedAt: minutes(0),
        durationMs: 1,
      }
      await forget(on.kernel)
      await recordRuns(off.kernel, [run])

      const whileOn = await report()
      const whileOff = await report(await adminSession(off.kernel, off.baseUrl))

      expect([whileOn.enabled, whileOff.enabled]).toEqual(
        [on, off].map((s) => s.kernel.config.features.heartbeat),
      )
      expect(whileOn).toEqual({
        enabled: true,
        checks: [],
        runs: [],
        notifications: [],
        channels: { provider: 'native', email: ADDRESSES },
      })
      expect(whileOff).toEqual({
        enabled: false,
        checks: [{ check: 'store', last: run, lastOkAt: run.startedAt }],
        runs: [run],
        notifications: [],
        // The native email provider only writes to the log, so its addresses are told nothing.
        channels: { provider: 'webhook', email: [] },
      })
    }, 60_000)

    it(`AC-1: without a token the report is refused 401, and to a signed-in customer 403 (${dialect})`, async () => {
      const visitor = await shopper(on.baseUrl).call('GET', REPORT)
      const customer = await (
        await accountSession(on.kernel, on.baseUrl, 'customer')
      ).send('GET', REPORT)

      expect([visitor.status, customer.status]).toEqual([401, 403])
      expect([visitor.body.data, customer.body.data]).toEqual([undefined, undefined])
    })
  })
}
