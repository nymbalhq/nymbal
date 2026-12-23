import { afterEach, describe, expect, it } from 'vitest'
import type { NymbalConfig } from '@nymbalhq/config'
import type { HeartbeatRun, NotificationsAdapter } from '@nymbalhq/types'
import { createCommandStore } from '../../../src/db/command-store.js'
import { openHeartbeatRecorder, type HeartbeatRecorder } from '../../../src/heartbeat-recorder.js'
import { createLogger } from '../../../src/logger.js'
import { createHeartbeatRunRepository } from '../../../src/repositories/heartbeat-run.js'
import { kernelConfig, type Dialect } from '../kernel.js'
import { fault, onlyRow, openBench, pushChannel, type PushChannel } from '../notifications.js'
import { writeUnserved } from '../raw.js'
import { clockAt, migrateTarget } from '../replica.js'

// What a heartbeat run leaves in the store's database, through the recorder the cron run opens: each check's record as
// it was written, and, when a write fails, a reason that is the database's own and none of the values it was given.
// Each case has a migrated database of its own.

export interface HeartbeatDatabase {
  target: string
  drop(): Promise<void>
}

const ADDRESS = 'owner@shop.example'
const DETAIL = `GET /health answered 503 for ${ADDRESS}`

const FULL: HeartbeatRun = {
  check: 'store',
  status: 'failed',
  step: 'checkout',
  detail: DETAIL,
  startedAt: '2026-07-14T10:00:00.000Z',
  durationMs: 1234,
  orderNumber: 'NYM-1042',
  paymentId: 'pi_heartbeat_1',
  refund: 'pending',
  unsettled: ['NYM-1040', 'NYM-1041'],
}
const BARE: HeartbeatRun = {
  check: 'card',
  status: 'ok',
  detail: 'charged and refunded',
  startedAt: '2026-07-14T10:00:05.000Z',
  durationMs: 0,
}

/** SQL that makes every insert into `table` fail, as on a full disk. */
function fullDisk(dialect: Dialect, table: string): string[] {
  if (dialect === 'sqlite') {
    return [
      `CREATE TRIGGER full_disk BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'disk is full'); END`,
    ]
  }
  return [
    `CREATE FUNCTION full_disk() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'disk is full'; END $$`,
    `CREATE TRIGGER full_disk BEFORE INSERT ON ${table} FOR EACH ROW EXECUTE FUNCTION full_disk()`,
  ]
}

export function heartbeatRecordsSuite(
  dialect: Dialect,
  fresh: () => Promise<HeartbeatDatabase>,
): void {
  describe(`what a heartbeat run leaves in the store's database (${dialect})`, () => {
    const opened: Array<{ close(): Promise<unknown> }> = []
    const databases: HeartbeatDatabase[] = []
    afterEach(async () => {
      for (const it of opened.splice(0)) await it.close()
      for (const db of databases.splice(0)) await db.drop()
    })

    async function database(...sql: string[]): Promise<string> {
      const db = await fresh()
      databases.push(db)
      await migrateTarget(dialect, db.target)
      for (const statement of sql) await writeUnserved(dialect, db.target, statement)
      return db.target
    }

    /** The kernel's config with the notifications slot on the injected adapter. */
    function customTelling(): NymbalConfig {
      const config = kernelConfig(dialect)
      return {
        ...config,
        commerce: { ...config.commerce, notifications: { provider: 'custom', email: [] } },
      }
    }

    async function recorder(
      target: string,
      push: PushChannel | NotificationsAdapter,
    ): Promise<HeartbeatRecorder> {
      const adapter = 'adapter' in push ? push.adapter : push
      const made = await openHeartbeatRecorder(customTelling(), {
        ...(dialect === 'sqlite' ? { sqlitePath: target } : { postgresUrl: target }),
        adapters: { notifications: adapter },
        env: {},
        logger: createLogger({ pretty: false, level: 'silent' }),
      })
      opened.push(made)
      return made
    }

    // Kills: an optional field dropped or renamed on the way in or out, a run read back from before `since`.
    it(`AC-16: a run with every field set and one with none come back from the database as they were recorded, from the start time asked for (${dialect})`, async () => {
      const target = await database()
      const recording = await recorder(target, pushChannel('ops-chat'))

      await recording.recordRun(FULL)
      await recording.recordRun(BARE)
      const store = createCommandStore(
        kernelConfig(dialect),
        dialect === 'sqlite' ? { sqlitePath: target } : { postgresUrl: target },
      )
      opened.push(store)
      const repo = createHeartbeatRunRepository(store)
      const all = await store.read((tx) => repo.listSince(tx, new Date(FULL.startedAt)))
      const later = await store.read((tx) => repo.listSince(tx, new Date(BARE.startedAt)))

      expect(recording.mode).toBe('store')
      expect(all).toStrictEqual([
        { id: expect.any(String), ...FULL },
        { id: expect.any(String), ...BARE },
      ])
      expect(later).toStrictEqual([all[1]])
    })

    // Kills: a failed statement's text, with every value it bound, reaching the run's stderr in place of the reason.
    it(`AC-13: when the database refuses the run's row, or its notification, the recorder goes direct saying the database's reason and none of the values it was given, and the push still goes out (${dialect})`, async () => {
      const outcomes = []
      for (const table of ['heartbeat_runs', 'notifications']) {
        const target = await database(...fullDisk(dialect, table))
        const push = pushChannel('ops-chat')
        const recording = await recorder(target, push)

        await recording.recordRun(FULL)
        const raised = await recording.notifier.raise(fault('heartbeat.store', { summary: DETAIL }))
        outcomes.push({
          table,
          mode: recording.mode,
          why: recording.why,
          raised: raised?.status,
          pushed: push.received.length,
        })
      }

      expect(outcomes).toEqual(
        ['heartbeat_runs', 'notifications'].map((table) => ({
          table,
          mode: 'direct',
          why: 'disk is full',
          raised: 'delivered',
          pushed: 1,
        })),
      )
    })

    it(`AC-13: a database the migration has not reached is not recorded to, and the reason names the missing table and no statement (${dialect})`, async () => {
      const target = await database('DROP TABLE heartbeat_runs')

      const recording = await recorder(target, pushChannel('ops-chat'))

      expect({ mode: recording.mode, why: recording.why }).toEqual({
        mode: 'direct',
        why:
          dialect === 'sqlite'
            ? 'no such table: heartbeat_runs'
            : 'relation "heartbeat_runs" does not exist',
      })
    })

    // Kills: the row's channel named by the config's `custom`, which no process can send, instead of by the adapter.
    it(`AC-14: an injected channel this run cannot build leaves its row pending under the adapter's name, and a process that can build it delivers the row (${dialect})`, async () => {
      const target = await database()
      const unbuilt = pushChannel('ops-chat')
      unbuilt.adapter.initialize = async () => {
        throw new Error('OPS_CHAT_TOKEN is set for the server alone')
      }
      const recording = await recorder(target, unbuilt)

      const raised = await recording.notifier.raise(fault('heartbeat.store'))
      const left = await openBench({ dialect, target })
      opened.push(left)
      const first = await onlyRow(left.raw, 'heartbeat.store')
      const server = pushChannel('ops-chat')
      await left
        .notifier({ push: server, clock: clockAt(new Date(Date.now() + 10 * 60_000)) })
        .deliverDue()
      const after = await onlyRow(left.raw, 'heartbeat.store')

      expect(raised?.status).toBe('pending')
      expect(first.channels).toEqual({ 'ops-chat': 'pending' })
      expect(server.received.map((d) => d.notification.id)).toEqual([raised?.id])
      expect(after).toMatchObject({ status: 'delivered', channels: { 'ops-chat': 'delivered' } })
    })
  })
}
