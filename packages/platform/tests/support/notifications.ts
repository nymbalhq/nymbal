import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  EmailAdapter,
  NotificationDelivery,
  NotificationsAdapter,
  NotifyResult,
  TransactionalEmail,
} from '@nymbalhq/types'
import { createCommandStore, type CommandStore } from '../../src/db/command-store.js'
import { createLogger } from '../../src/logger.js'
import { createNotifier, type Notifier } from '../../src/notifications/notifier.js'
import { kernelConfig, type Dialect } from './kernel.js'
import { openRaw, type RawReader } from './raw.js'
import { migrateTarget, type Clock } from './replica.js'

// What the notifier's tests share: a push channel and a mail channel that answer as the test says and keep what they
// were given, a notifier on a database the test owns and a clock it moves, and the `notifications` rows as a second
// connection reads them. Nothing here knows how the notifier decides.

/**
 * How a channel answers one send: it takes the notification, refuses it for good, or fails in a way worth a retry.
 */
export type Answer = 'take' | 'refuse' | 'fail'
export const ANSWERS: readonly Answer[] = ['take', 'refuse', 'fail']

const NOTIFY_RESULTS: Record<Answer, NotifyResult> = {
  take: { delivered: true, retryable: false },
  refuse: { delivered: false, retryable: false, detail: '400' },
  fail: { delivered: false, retryable: true, detail: '503' },
}

export interface PushChannel {
  adapter: NotificationsAdapter
  /** Every delivery handed to the adapter, in order. */
  received: NotificationDelivery[]
  /** How the sends from now on are answered. */
  answer: (delivery: NotificationDelivery) => Answer | Promise<Answer>
}

/** A push provider of the test's own. `providerName` is the name its channel carries. */
export function pushChannel(providerName = 'webhook'): PushChannel {
  const channel: PushChannel = {
    received: [],
    answer: () => 'take',
    adapter: {
      kind: 'notifications',
      providerName,
      producesEvents: [],
      consumesEvents: [],
      capabilities: () => ['push'],
      initialize: async () => undefined,
      healthCheck: async () => ({ status: 'healthy' }),
      async notify(delivery: NotificationDelivery) {
        channel.received.push(structuredClone(delivery))
        return NOTIFY_RESULTS[await channel.answer(delivery)]
      },
    },
  }
  return channel
}

export interface MailChannel {
  adapter: EmailAdapter
  /** Every mail handed to the adapter, in order, taken or not. */
  sent: TransactionalEmail[]
  answer: (mail: TransactionalEmail) => Answer
}

/** An email provider of the test's own: `refuse` answers `accepted: false`, `fail` throws. */
export function mailChannel(): MailChannel {
  const channel: MailChannel = {
    sent: [],
    answer: () => 'take',
    adapter: {
      kind: 'email',
      providerName: 'test-post',
      producesEvents: [],
      consumesEvents: [],
      capabilities: () => ['transactional'],
      initialize: async () => undefined,
      healthCheck: async () => ({ status: 'healthy' }),
      async sendTransactional(mail: TransactionalEmail) {
        channel.sent.push(structuredClone(mail))
        const answer = channel.answer(mail)
        if (answer === 'fail') throw new Error('451 try again later')
        return { messageId: null, accepted: answer === 'take' }
      },
      syncCustomerToList: async () => undefined,
      removeCustomerFromList: async () => undefined,
    },
  }
  return channel
}

// ─── The notifier on a database ─────────────────────────────────────────────────────────────────────────────────────

export const STORE_INFO = { name: 'Test Store', url: 'https://shop.example' }
export const START = new Date('2026-07-14T10:00:00.000Z')

export interface NotifierOptions {
  push?: PushChannel
  mail?: { channel: MailChannel; to: readonly string[] }
  clock: Clock
  channelTimeoutMs?: number
}

export interface Bench {
  dialect: Dialect
  target: string
  raw: RawReader
  /** A command store of its own on the bench's database: another process's connection. Closed with the bench. */
  open(): CommandStore
  /** A notifier over `store` (a store of its own by default). */
  notifier(options: NotifierOptions, store?: CommandStore): Notifier
  close(): Promise<void>
}

/** A migrated database, by default a SQLite file of the bench's own, with as many stores and notifiers as asked for. */
export async function openBench(
  database: { dialect: Dialect; target: string } | undefined = undefined,
): Promise<Bench> {
  const dir =
    database === undefined ? mkdtempSync(join(tmpdir(), 'notifications-bench-')) : undefined
  const { dialect, target } = database ?? {
    dialect: 'sqlite' as const,
    target: join(dir!, 'store.sqlite'),
  }
  await migrateTarget(dialect, target)
  const raw = openRaw(dialect, target)
  const stores: CommandStore[] = []
  const logger = createLogger({ pretty: false, level: 'silent' })
  const bench: Bench = {
    dialect,
    target,
    raw,
    open() {
      const store = createCommandStore(
        kernelConfig(dialect),
        dialect === 'sqlite' ? { sqlitePath: target } : { postgresUrl: target },
      )
      stores.push(store)
      return store
    },
    notifier(options, store = bench.open()) {
      return createNotifier({
        adapter: (options.push ?? pushChannel()).adapter,
        email:
          options.mail === undefined
            ? null
            : { adapter: options.mail.channel.adapter, to: options.mail.to },
        storeInfo: STORE_INFO,
        store,
        logger,
        now: () => options.clock.now(),
        ...(options.channelTimeoutMs !== undefined && {
          channelTimeoutMs: options.channelTimeoutMs,
        }),
      })
    },
    async close() {
      for (const store of stores.splice(0)) await store.close()
      await raw.close()
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
    },
  }
  return bench
}

/** A raise's input: a failed store check unless the test says otherwise. */
export function fault(
  key: string,
  over: Partial<Parameters<Notifier['raise']>[0]> = {},
): Parameters<Notifier['raise']>[0] {
  return {
    key,
    severity: 'critical',
    title: 'The store check failed',
    summary: 'GET /health answered 503',
    source: 'heartbeat',
    ...over,
  }
}

export const RECOVERED = {
  title: 'The store check passed',
  summary: 'order NYM-1 placed and cancelled',
  source: 'heartbeat',
}

// ─── What is stored ─────────────────────────────────────────────────────────────────────────────────────────────────

export interface NotificationRow {
  id: string
  key: string
  state: string
  severity: string
  title: string
  summary: string
  source: string
  data: Record<string, unknown>
  occurredAt: string
  createdAt: string
  status: string
  channels: Record<string, string>
  attempts: number
  nextAttemptAt: string | null
  deliveredAt: string | null
  failedAt: string | null
  lastError: string | null
}

const instant = (value: unknown): string | null =>
  value == null ? null : new Date(value as string | number | Date).toISOString()
const json = <T>(value: unknown): T =>
  (typeof value === 'string' ? JSON.parse(value) : (value ?? {})) as T

/** The `notifications` rows whose key starts with `prefix`, as another connection sees them, by `id`. */
export async function notificationRows(raw: RawReader, prefix = ''): Promise<NotificationRow[]> {
  const rows = await raw.rows<Record<string, unknown>>(
    'SELECT * FROM notifications WHERE key LIKE ? ORDER BY id',
    [`${prefix}%`],
  )
  return rows.map((r) => ({
    id: String(r['id']),
    key: String(r['key']),
    state: String(r['state']),
    severity: String(r['severity']),
    title: String(r['title']),
    summary: String(r['summary']),
    source: String(r['source']),
    data: json(r['data']),
    occurredAt: instant(r['occurred_at'])!,
    createdAt: instant(r['created_at'])!,
    status: String(r['status']),
    channels: json(r['channels']),
    attempts: Number(r['attempts']),
    nextAttemptAt: instant(r['next_attempt_at']),
    deliveredAt: instant(r['delivered_at']),
    failedAt: instant(r['failed_at']),
    lastError: r['last_error'] == null ? null : String(r['last_error']),
  }))
}

/** The one row of `key`; throws when there is another number of them. */
export async function onlyRow(raw: RawReader, key: string): Promise<NotificationRow> {
  const rows = (await notificationRows(raw, key)).filter((row) => row.key === key)
  if (rows.length !== 1) throw new Error(`${rows.length} notifications rows for ${key}, not one`)
  return rows[0]!
}

/** Resolves once `done` holds; throws, naming `what`, after `withinMs` of real time. */
export async function eventually(
  done: () => boolean | Promise<boolean>,
  what: string,
  withinMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + withinMs
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`${what}: not so after ${withinMs} ms`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}
