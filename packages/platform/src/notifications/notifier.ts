import { v7 as uuidv7 } from 'uuid'
import {
  errorText,
  type EmailAdapter,
  type Logger,
  type Notification,
  type NotificationSeverity,
  type NotificationState,
  type NotificationTestChannel,
  type NotificationsAdapter,
} from '@nymbalhq/types'
import type { CommandStore } from '../db/command-store.js'
import { FREE_TEXT_EMAIL } from '../customer-fields.js'
import {
  createNotificationRepository,
  type ChannelState,
  type NotificationRecord,
  type NotificationStatus,
} from '../repositories/notification.js'
import { scrub } from '../settings/secret-set.js'

// The kernel's side of telling the merchant: which notifications are written, who they go to, and who may send each
// attempt. A key is told `firing` once until it is `resolved`, unless nobody was told or a raise names a subject the
// firing has not told, at most once in six hours; every attempt is claimed and leased, so a cron run and every server
// can deliver from one table without sending one attempt twice.

export interface RaiseInput {
  key: string
  severity: NotificationSeverity
  title: string
  summary: string
  source: string
  data?: Notification['data']
  occurredAt?: Date
  /** What this raise is about, one by one: a further one is told while the key fires. */
  subjects?: readonly string[]
}

export interface DeliveryReport {
  id: string
  key: string
  state: NotificationState
  status: NotificationStatus
  attempts: number
  lastError?: string
}

export interface Notifier {
  /**
   * Null: the key is already firing at a higher severity, or at this one with a notification that names every subject
   * of this raise or is less than six hours old.
   */
  raise(input: RaiseInput): Promise<DeliveryReport | null>
  /** Null: the key is not firing. */
  resolve(
    key: string,
    input: Pick<RaiseInput, 'title' | 'summary' | 'source'>,
  ): Promise<DeliveryReport | null>
  /** Every pending notification due now, attempted; none without a store. */
  deliverDue(): Promise<DeliveryReport[]>
  /**
   * One attempt of a test notification on each channel a raised one would go to, together and bounded: what each
   * answered. Writes no row and reads no key's state; a channel's fault is its answer, never a rejection.
   */
  test(): Promise<NotificationTestChannel[]>
  /** The push provider and the addresses this notifier mails. */
  readonly channels: { provider: string; email: string[] }
}

export interface NotifierDeps {
  adapter: NotificationsAdapter
  email: { adapter: EmailAdapter; to: readonly string[] } | null
  storeInfo: { name: string; url?: string }
  /** Absent: nothing is recorded, and each raise is sent on the spot. */
  store?: CommandStore
  logger: Logger
  now?: () => Date
  sleep?: (ms: number) => Promise<void>
  /** The bound on one channel's send; a claim's lease is twice it. */
  channelTimeoutMs?: number
}

const RANK: Record<NotificationSeverity, number> = { info: 0, warning: 1, critical: 2 }
const TITLE_MAX = 120
const SUMMARY_MAX = 1000
const LAST_ERROR_MAX = 500
const MAX_ATTEMPTS = 6
const CHANNEL_TIMEOUT_MS = 15_000
/** Without a store: the waits between a channel's three tries. */
const DIRECT_WAITS_MS = [1_000, 4_000]
const DUE_BATCH = 50
const ADDRESS_REMOVED = '[address removed]'
const EMAIL_CHANNEL = 'email:'
const TEST_KEY = 'notifications.test'
/** How long after a firing notification a raise with a subject it has not told is sent. */
const FURTHER_AFTER_MS = 6 * 60 * 60 * 1000

/** `text` with every address-shaped string replaced, cut to `max` characters. */
function clean(text: string, max?: number): string {
  const kept = text.replace(FREE_TEXT_EMAIL, ADDRESS_REMOVED)
  return max === undefined || kept.length <= max ? kept : `${kept.slice(0, max - 1)}…`
}

/** `text` as it may leave this process: no secret this process knows, no address-shaped string, at most `max`. */
export function outgoingText(text: string, max?: number): string {
  return clean(scrub(text), max)
}

function cleanData(data: Notification['data'] = {}): Notification['data'] {
  return Object.fromEntries(
    Object.entries(data).map(([name, value]) => [
      name,
      typeof value === 'string' ? outgoingText(value) : value,
    ]),
  )
}

/** The subjects a firing row's data has told, as written by `withSubjects`. */
function subjectsOf(row: NotificationRecord | null): string[] {
  const value = row?.state === 'firing' ? row.data['subjects'] : undefined
  return typeof value === 'string' ? (JSON.parse(value) as string[]) : []
}

/** `data` holding `subjects` as a JSON array, none when empty; each subject as it is stored, so they compare as such. */
function withSubjects(
  data: Notification['data'] = {},
  subjects: readonly string[],
): Notification['data'] {
  return subjects.length === 0 ? data : { ...data, subjects: JSON.stringify(subjects) }
}

/** Wait after attempt `n` of a row left pending: 4^n seconds. */
const retryWaitMs = (attempt: number) => 4 ** attempt * 1000

interface ChannelAnswer {
  state: ChannelState
  detail?: string
}

type Sender = (notification: Notification) => Promise<ChannelAnswer>

/** Where a set of channels stands after one attempt, and what each that has not taken it said. */
interface Attempted {
  channels: Record<string, ChannelState>
  lastError: string | null
}

function statusAfter(
  channels: Record<string, ChannelState>,
  attempt: number,
): Exclude<NotificationStatus, 'superseded'> {
  const states = Object.values(channels)
  if (states.every((state) => state === 'delivered')) return 'delivered'
  if (states.includes('pending')) return attempt >= MAX_ATTEMPTS ? 'failed' : 'pending'
  return 'failed'
}

const asNotification = (row: NotificationRecord): Notification => ({
  id: row.id,
  key: row.key,
  state: row.state,
  severity: row.severity,
  title: row.title,
  summary: row.summary,
  source: row.source,
  occurredAt: row.occurredAt,
  data: row.data,
})

function reportOf(
  row: Pick<NotificationRecord, 'id' | 'key' | 'state'>,
  status: NotificationStatus,
  attempts: number,
  lastError: string | null,
): DeliveryReport {
  return {
    id: row.id,
    key: row.key,
    state: row.state,
    status,
    attempts,
    ...(lastError !== null && { lastError }),
  }
}

export function createNotifier(deps: NotifierDeps): Notifier {
  const now = deps.now ?? (() => new Date())
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const boundMs = deps.channelTimeoutMs ?? CHANNEL_TIMEOUT_MS
  const leaseMs = 2 * boundMs
  const logger = deps.logger.child({ component: 'notifier' })

  /** A send that never rejects and answers within the bound: a throw, a rejection or the bound is worth a retry. */
  const bounded =
    (send: (notification: Notification) => Promise<ChannelAnswer>): Sender =>
    async (notification) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const timedOut = new Promise<ChannelAnswer>((resolve) => {
        timer = setTimeout(
          () => resolve({ state: 'pending', detail: `timed out after ${boundMs} ms` }),
          boundMs,
        )
      })
      try {
        return await Promise.race([
          Promise.resolve()
            .then(() => send(notification))
            .catch((err: unknown) => ({ state: 'pending' as const, detail: errorText(err) })),
          timedOut,
        ])
      } finally {
        clearTimeout(timer)
      }
    }

  const senders: Record<string, Sender> = {}
  const addresses = deps.email?.to ?? []
  // A log line tells nobody when there is somebody to tell.
  if (!(deps.adapter.providerName === 'native' && addresses.length > 0)) {
    senders[deps.adapter.providerName] = bounded(async (notification) => {
      const result = await deps.adapter.notify({ notification, store: deps.storeInfo })
      if (result.delivered === true) return { state: 'delivered' }
      return {
        state: result.retryable ? 'pending' : 'refused',
        detail: result.detail ?? 'not delivered',
      }
    })
  }
  for (const to of addresses) {
    const mailer = deps.email!.adapter
    senders[`${EMAIL_CHANNEL}${to}`] = bounded(async (n) => {
      const sent = await mailer.sendTransactional({
        template: 'notification',
        to,
        vars: {
          storeName: deps.storeInfo.name,
          heading: n.state === 'resolved' ? `Resolved: ${n.title}` : n.title,
          title: n.title,
          summary: n.summary,
          severity: n.severity,
          occurredAt: n.occurredAt,
          key: n.key,
          state: n.state,
        },
      })
      return sent.accepted ? { state: 'delivered' } : { state: 'refused', detail: 'not accepted' }
    })
  }
  const allPending = (): Record<string, ChannelState> =>
    Object.fromEntries(Object.keys(senders).map((channel) => [channel, 'pending' as const]))

  /** Sends every channel still pending, together. */
  async function sendPending(
    notification: Notification,
    channels: Record<string, ChannelState>,
  ): Promise<Attempted> {
    const pending = Object.keys(channels).filter((channel) => channels[channel] === 'pending')
    const answers = new Map(
      await Promise.all(
        pending.map(async (channel) => {
          const send = senders[channel]
          const answer: ChannelAnswer =
            send === undefined
              ? { state: 'pending', detail: 'no such channel in this process' }
              : await send(notification)
          return [channel, answer] as const
        }),
      ),
    )
    const next: Record<string, ChannelState> = {}
    const problems: string[] = []
    for (const [channel, before] of Object.entries(channels)) {
      const answer = answers.get(channel)
      next[channel] = answer?.state ?? before
      if (answer !== undefined && answer.state !== 'delivered') {
        problems.push(`${channel}: ${answer.detail ?? answer.state}`)
      } else if (answer === undefined && before === 'refused') {
        problems.push(`${channel}: refused`)
      }
    }
    const lastError =
      problems.length === 0 ? null : outgoingText(problems.join('; '), LAST_ERROR_MAX)
    return { channels: next, lastError }
  }

  function draft(state: NotificationState, input: RaiseInput, data: Notification['data']) {
    const at = now()
    return {
      at,
      notification: {
        id: uuidv7(),
        key: input.key,
        state,
        severity: state === 'resolved' ? ('info' as const) : input.severity,
        title: outgoingText(input.title, TITLE_MAX),
        summary: outgoingText(input.summary, SUMMARY_MAX),
        source: input.source,
        occurredAt: (input.occurredAt ?? at).toISOString(),
        data: cleanData(data),
      } satisfies Notification,
    }
  }

  async function test(): Promise<NotificationTestChannel[]> {
    const { notification } = draft(
      'firing',
      {
        key: TEST_KEY,
        severity: 'info',
        title: `Test notification from ${deps.storeInfo.name}`,
        summary: 'Sent from the admin to check that alerts reach you. Nothing is wrong.',
        source: 'admin',
      },
      {},
    )
    return Promise.all(
      Object.entries(senders).map(async ([channel, send]) => {
        const answer = await send(notification)
        if (answer.state === 'delivered') return { channel, delivered: true }
        return {
          channel,
          delivered: false,
          detail: outgoingText(answer.detail ?? answer.state, LAST_ERROR_MAX),
        }
      }),
    )
  }
  const channels = { provider: deps.adapter.providerName, email: [...addresses] }

  const store = deps.store
  if (store === undefined) {
    return {
      test,
      channels,
      async raise(input) {
        const own = (input.subjects ?? []).map((subject) => outgoingText(subject))
        const { notification } = draft(
          'firing',
          input,
          withSubjects({ ...input.data, recorded: false }, own),
        )
        let attempted: Attempted = { channels: allPending(), lastError: null }
        let tries = 0
        for (;;) {
          tries += 1
          attempted = await sendPending(notification, attempted.channels)
          const left = Object.values(attempted.channels).includes('pending')
          if (!left || tries > DIRECT_WAITS_MS.length) break
          await sleep(DIRECT_WAITS_MS[tries - 1]!)
        }
        const delivered = Object.values(attempted.channels).every((s) => s === 'delivered')
        return reportOf(
          notification,
          delivered ? 'delivered' : 'failed',
          tries,
          attempted.lastError,
        )
      },
      resolve: async () => null,
      deliverDue: async () => [],
    }
  }

  const repo = createNotificationRepository(store)

  /** Attempt `row.attempts`, which this caller holds from `claimedAt`, and its one conditional result write. */
  async function attempt(row: NotificationRecord, claimedAt: Date): Promise<DeliveryReport> {
    const attempted = await sendPending(asNotification(row), row.channels)
    const status = statusAfter(attempted.channels, row.attempts)
    const settled = await store!.transaction((tx) =>
      repo.settle(tx, row.id, row.attempts, {
        status,
        channels: attempted.channels,
        nextAttemptAt:
          status === 'pending' ? new Date(claimedAt.getTime() + retryWaitMs(row.attempts)) : null,
        lastError: attempted.lastError,
        taken: Object.values(attempted.channels).includes('delivered'),
        at: now(),
      }),
    )
    if (!settled) {
      // Superseded, or claimed again past its lease, while this attempt was out: what the row says now stands.
      const current = await store!.read((tx) => repo.find(tx, row.id))
      return reportOf(
        row,
        current?.status ?? status,
        current?.attempts ?? row.attempts,
        current?.lastError ?? null,
      )
    }
    if (status === 'failed') {
      logger.warn(
        { id: row.id, key: row.key, attempts: row.attempts, lastError: attempted.lastError },
        `notification ${row.state} ${row.key} failed: nobody more will be sent it`,
      )
    }
    return reportOf(row, status, row.attempts, attempted.lastError)
  }

  /**
   * Writes a claimed row when `writes` says so of the key's current row and of whether the raise names a subject that
   * row has not told, superseding the key's pending rows, and attempts it. A firing row keeps its own subjects and those
   * the current firing row told.
   */
  async function write(
    state: NotificationState,
    input: RaiseInput,
    writes: (current: NotificationRecord | null, further: boolean) => boolean,
  ): Promise<DeliveryReport | null> {
    // Drafted once the write lock is held: a row is never older than one committed before it, and a wait for the
    // lock does not use up the lease.
    const written = await store!.transaction(async (tx) => {
      const current = await repo.current(tx, input.key)
      const told = subjectsOf(current)
      const own = (input.subjects ?? []).map((subject) => outgoingText(subject))
      if (
        !writes(
          current,
          own.some((subject) => !told.includes(subject)),
        )
      )
        return null
      const data =
        state === 'firing'
          ? withSubjects(input.data, [...own, ...told.filter((subject) => !own.includes(subject))])
          : {}
      const { at, notification } = draft(state, input, data)
      const row: NotificationRecord = {
        ...notification,
        createdAt: at.toISOString(),
        status: 'pending',
        channels: allPending(),
        attempts: 1,
        nextAttemptAt: new Date(at.getTime() + leaseMs).toISOString(),
        deliveredAt: null,
        failedAt: null,
        lastError: null,
      }
      await repo.supersede(tx, input.key)
      await repo.insert(tx, row)
      return { row, at }
    })
    return written === null ? null : attempt(written.row, written.at)
  }

  return {
    test,
    channels,
    raise(input) {
      return write('firing', input, (current, further) => {
        if (current?.state !== 'firing') return true
        const [was, is] = [RANK[current.severity], RANK[input.severity]]
        if (was !== is) return was < is
        return further && now().getTime() - Date.parse(current.createdAt) >= FURTHER_AFTER_MS
      })
    },
    resolve(key, input) {
      return write(
        'resolved',
        { ...input, key, severity: 'info' },
        (current) => current?.state === 'firing',
      )
    },
    async deliverDue() {
      const at = now()
      const due = await store.read((tx) => repo.listDue(tx, at, DUE_BATCH))
      const reports = await Promise.all(
        due.map(async (row): Promise<DeliveryReport | null> => {
          if (row.attempts >= MAX_ATTEMPTS) {
            const failed = await store.transaction((tx) =>
              repo.failUnsent(tx, row.id, row.attempts, at),
            )
            return failed ? reportOf(row, 'failed', row.attempts, row.lastError) : null
          }
          const claim = await store.transaction(async (tx) => {
            const claimedAt = now()
            const claimed = await repo.claim(
              tx,
              row.id,
              row.attempts,
              claimedAt,
              new Date(claimedAt.getTime() + leaseMs),
            )
            return claimed === null ? null : { claimed, claimedAt }
          })
          return claim === null ? null : attempt(claim.claimed, claim.claimedAt)
        }),
      )
      return reports.filter((report): report is DeliveryReport => report !== null)
    },
  }
}
