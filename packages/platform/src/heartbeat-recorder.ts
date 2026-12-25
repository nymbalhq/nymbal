import { existsSync } from 'node:fs'
import { resolve as resolvePath } from 'node:path'
import type { NymbalConfig } from '@nymbalhq/config'
import {
  ConfigError,
  errorText,
  type EmailAdapter,
  type HeartbeatRun,
  type Logger,
  type NotificationsAdapter,
  type Order,
} from '@nymbalhq/types'
import { createCommandStore, sqliteFile, type CommandStore } from './db/command-store.js'
import { failureReason } from './db/query-error.js'
import { isNotConfigured } from './adapters/not-configured.js'
import {
  checkInjectedSlot,
  resolveEmailAdapter,
  resolveNotificationsAdapter,
  type InjectedAdapters,
} from './adapters/registry.js'
import { createHeartbeatRunRepository } from './repositories/heartbeat-run.js'
import { createOrderRepository } from './repositories/order.js'
import { createNotificationRepository } from './repositories/notification.js'
import { createNotifier, outgoingText, type Notifier } from './notifications/notifier.js'
import { loadBootSettings } from './settings/load.js'
import type { SettingValue } from './settings/resolve.js'

// A heartbeat run's record and its notifications, outside the store: the run writes the store's database itself, as
// `nymbal events retry` does, so nothing depends on the API it checks. When that database cannot be used, the run
// still tells the merchant, straight to each channel: a lost record is better than a lost alert.

export interface OpenHeartbeatRecorderOptions {
  /** The project's `adapters` export: a `custom` slot resolves as it does in the store. */
  adapters?: InjectedAdapters
  sqlitePath?: string
  postgresUrl?: string
  env: NodeJS.ProcessEnv
  logger: Logger
  /** The notifications adapter's own logger, where `native` writes its warning (default `logger`). */
  notificationsLogger?: Logger
  /** How long reading the boot settings and opening the store may take together, and building each slot (10 s). */
  openTimeoutMs?: number
}

export interface HeartbeatRecorder {
  /** `direct`: the store cannot be used, so nothing is recorded and each raise is sent on the spot. */
  readonly mode: 'store' | 'direct'
  /** Why the store cannot be used, in one line; set in direct mode. */
  readonly why: string | undefined
  /** The notifications slot could not be built although the store's settings were read: a refusal. */
  readonly misconfigured?: string
  /** The email slot could not be built, or only writes to the log. */
  readonly emailProblem?: string
  notifier: Notifier
  /** Store mode: one row; direct mode: nothing. */
  recordRun(run: HeartbeatRun): Promise<void>
  /**
   * The payments the webhook check asks the provider about: the orders the newest `webhooks` run left unsettled that
   * are still pending, at any age, then the newest 50 others that are pending, hold a payment intent, are not the
   * heartbeat's own and were created 24 hours to 15 minutes before `now`. Direct mode, or a database error (which
   * makes it direct): none.
   */
  pendingPayments(now: Date): Promise<PendingPayment[]>
  close(): Promise<void>
}

/** An order the webhook check asks the provider about. */
export interface PendingPayment {
  orderNumber: string
  paymentIntentId: string
  createdAt: string
}

const MINUTE_MS = 60_000
/** A checkout younger than this may still be at the provider's payment page. */
const PENDING_FROM_MS = 15 * MINUTE_MS
const PENDING_TO_MS = 24 * 60 * MINUTE_MS
const PENDING_LIMIT = 50
const PENDING_PAGE = 100

const OPEN_TIMEOUT_MS = 10_000
const CLOSE_TIMEOUT_MS = 5_000

class NoAnswer extends Error {}

/** `work`, or a NoAnswer rejection once `ms` have passed; what it gives after that goes to `late`. */
async function within<T>(
  ms: number,
  work: () => Promise<T>,
  late?: (value: T) => void,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const working = work()
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new NoAnswer(`no answer within ${ms} ms`)), ms)
  })
  try {
    return await Promise.race([working, timedOut])
  } catch (error) {
    if (late !== undefined) working.then(late, () => undefined)
    throw error
  } finally {
    clearTimeout(timer)
  }
}

/** The store, opened writable, with both of the run's tables in it. */
async function openStore(
  config: NymbalConfig,
  storage: { sqlitePath?: string; postgresUrl?: string },
): Promise<CommandStore> {
  const store = createCommandStore(config, storage)
  try {
    // A query on each table: a database the migration has not reached has neither.
    await store.read(async (tx) => {
      await createHeartbeatRunRepository(store).listSince(tx, new Date())
      await createNotificationRepository(store).listDue(tx, new Date(0), 1)
    })
    return store
  } catch (error) {
    void store.close().catch(() => undefined)
    throw error
  }
}

/** A channel this process could not build: each send fails, worth a retry by a process that can. */
function unbuiltPush(providerName: string, reason: string): NotificationsAdapter {
  return {
    kind: 'notifications',
    providerName,
    capabilities: () => ['push'],
    producesEvents: [],
    consumesEvents: [],
    initialize: async () => undefined,
    healthCheck: async () => ({ status: 'down', detail: reason }),
    notify: async () => ({ delivered: false, retryable: true, detail: reason }),
  }
}

function unbuiltMail(reason: string): EmailAdapter {
  return {
    kind: 'email',
    providerName: 'unbuilt',
    capabilities: () => ['transactional'],
    producesEvents: [],
    consumesEvents: [],
    initialize: async () => undefined,
    healthCheck: async () => ({ status: 'down', detail: reason }),
    sendTransactional: async () => {
      throw new Error(reason)
    },
    syncCustomerToList: async () => undefined,
    removeCustomerFromList: async () => undefined,
  }
}

/** Never rejects: whatever cannot be opened or built is a direct mode, a failing channel or a reason. */
export async function openHeartbeatRecorder(
  config: NymbalConfig,
  options: OpenHeartbeatRecorderOptions,
): Promise<HeartbeatRecorder> {
  const { logger, env } = options
  const storage = {
    ...(options.sqlitePath !== undefined && { sqlitePath: options.sqlitePath }),
    ...(options.postgresUrl !== undefined && { postgresUrl: options.postgresUrl }),
  }
  const boundMs = options.openTimeoutMs ?? OPEN_TIMEOUT_MS
  const deadline = Date.now() + boundMs
  const left = () => Math.max(0, deadline - Date.now())

  let store: CommandStore | undefined
  let why: string | undefined
  let settings: readonly SettingValue[] = []
  let settingsRead = false
  try {
    if (config.infrastructure.commandStore === 'sqlite') {
      const path = sqliteFile(storage)
      if (!existsSync(resolvePath(path))) throw new Error(`no database at ${path}`)
    }
    try {
      settings = (await within(left(), () => loadBootSettings(config, { storage, env, logger })))
        .values
      settingsRead = true
    } catch (error) {
      // A saved setting this run cannot read (a secret under a key it lacks) says nothing of the database.
      if (!(error instanceof ConfigError)) throw error
    }
    store = await within(
      left(),
      () => openStore(config, storage),
      (late) => void late.close().catch(() => undefined),
    )
  } catch (error) {
    why = outgoingText(failureReason(error))
  }

  // Only settings that were read show a refusal: otherwise a secret may sit in them unread.
  const refusable = store !== undefined && settingsRead
  let misconfigured: string | undefined
  let adapter: NotificationsAdapter
  const provider = config.commerce.notifications.provider
  // The channel's name is the adapter's, as the server that retries it names it.
  const channel =
    provider === 'custom' ? (options.adapters?.notifications?.providerName ?? provider) : provider
  try {
    checkInjectedSlot(config, 'notifications', options.adapters)
    adapter = await within(boundMs, () =>
      resolveNotificationsAdapter(
        config,
        options.notificationsLogger ?? logger,
        options.adapters,
        settings,
        env,
      ),
    )
    if (isNotConfigured(adapter) && refusable) {
      misconfigured = outgoingText(
        (await adapter.healthCheck()).detail ?? `${provider} is not configured`,
      )
    }
  } catch (error) {
    const reason = outgoingText(errorText(error))
    adapter = unbuiltPush(channel, `the notifications provider did not build: ${reason}`)
    if (refusable && !(error instanceof NoAnswer)) misconfigured = reason
  }

  const to = config.commerce.notifications.email
  let email: { adapter: EmailAdapter; to: readonly string[] } | null = null
  let emailProblem: string | undefined
  if (to.length > 0 && config.commerce.email.provider === 'native') {
    emailProblem = 'commerce.email is the native provider, which only writes to the log'
  } else if (to.length > 0) {
    let mailer: EmailAdapter
    try {
      checkInjectedSlot(config, 'email', options.adapters)
      mailer = await within(boundMs, () =>
        resolveEmailAdapter(config, logger, options.adapters, settings),
      )
      if (isNotConfigured(mailer)) {
        emailProblem = outgoingText(
          (await mailer.healthCheck()).detail ?? 'the email provider is not configured',
        )
      }
    } catch (error) {
      emailProblem = `the email provider did not build: ${outgoingText(errorText(error))}`
      mailer = unbuiltMail(emailProblem)
    }
    email = { adapter: mailer, to }
  }

  const storeInfo = {
    name: config.store.name,
    ...(config.store.url !== undefined && { url: config.store.url }),
  }
  const direct = createNotifier({ adapter, email, storeInfo, logger })
  let recording =
    store === undefined ? undefined : createNotifier({ adapter, email, storeInfo, logger, store })

  /** A database error: the rest of the run is direct. */
  const toDirect = (error: unknown) => {
    why = outgoingText(failureReason(error))
    const failed = store
    store = undefined
    recording = undefined
    void failed?.close().catch(() => undefined)
  }

  /** `call` on the store's notifier, and again without the store when the database fails it. */
  async function guarded<T>(call: (notifier: Notifier) => Promise<T>): Promise<T> {
    if (recording !== undefined) {
      try {
        return await call(recording)
      } catch (error) {
        toDirect(error)
      }
    }
    return call(direct)
  }

  return {
    get mode() {
      return store === undefined ? 'direct' : 'store'
    },
    get why() {
      return why
    },
    ...(misconfigured !== undefined && { misconfigured }),
    ...(emailProblem !== undefined && { emailProblem }),
    notifier: {
      raise: (input) => guarded((n) => n.raise(input)),
      resolve: (key, input) => guarded((n) => n.resolve(key, input)),
      deliverDue: () => guarded((n) => n.deliverDue()),
      // A test touches no database, so the direct notifier sends it.
      test: () => direct.test(),
      channels: direct.channels,
    },
    async recordRun(run) {
      const open = store
      if (open === undefined) return
      try {
        await open.transaction((tx) => createHeartbeatRunRepository(open).insert(tx, run))
      } catch (error) {
        toDirect(error)
      }
    },
    async pendingPayments(now) {
      const open = store
      if (open === undefined) return []
      const orders = createOrderRepository(open)
      const held = (order: Order | null): PendingPayment | undefined =>
        order?.status === 'pending' && order.paymentIntentId !== null
          ? {
              orderNumber: order.orderNumber,
              paymentIntentId: order.paymentIntentId,
              createdAt: order.createdAt,
            }
          : undefined
      try {
        // In sequence: a Postgres transaction is one connection, which runs one query at a time.
        return await open.read(async (tx) => {
          const last = await createHeartbeatRunRepository(open).newestOf(tx, 'webhooks')
          const found: PendingPayment[] = []
          const seen = new Set<string>()
          for (const orderNumber of last?.unsettled ?? []) {
            if (seen.has(orderNumber)) continue
            seen.add(orderNumber)
            const followed = held(await orders.findByOrderNumber(tx, orderNumber))
            if (followed !== undefined) found.push(followed)
          }
          const window = {
            status: 'pending' as const,
            from: new Date(now.getTime() - PENDING_TO_MS).toISOString(),
            to: new Date(now.getTime() - PENDING_FROM_MS).toISOString(),
          }
          let others = 0
          for (let offset = 0; others < PENDING_LIMIT; offset += PENDING_PAGE) {
            const page = await orders.list(tx, { ...window, limit: PENDING_PAGE, offset })
            for (const order of page) {
              const other = held(order)
              if (other === undefined || seen.has(other.orderNumber)) continue
              found.push(other)
              others += 1
              if (others === PENDING_LIMIT) break
            }
            if (page.length < PENDING_PAGE) break
          }
          return found
        })
      } catch (error) {
        toDirect(error)
        return []
      }
    },
    async close() {
      const open = store
      store = undefined
      recording = undefined
      if (open !== undefined) {
        await within(CLOSE_TIMEOUT_MS, () => open.close()).catch(() => undefined)
      }
    },
  }
}
