import { randomBytes, randomUUID } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { NymbalConfig } from '@nymbalhq/config'
import {
  currencyExponent,
  renderEmailTemplate,
  type EmailAdapter,
  type NymbalEvent,
  type TransactionalEmail,
} from '@nymbalhq/types'
import { createCommandStore } from '../../../src/db/command-store.js'
import { runMigrations } from '../../../src/db/migrate.js'
import { createLogger } from '../../../src/logger.js'
import { serveKernel, type ServedKernel } from '../http.js'
import { kernelConfig, MIGRATIONS_ROOT, type Dialect, type Kernel } from '../kernel.js'
import { eventRows } from '../outbox.js'
import { openRaw, writeRaw, writeUnserved, type RawReader } from '../raw.js'
import { primedShopper } from '../security.js'

// Back-in-stock and price-drop alerts on one dialect, over HTTP against a kernel built from `src/` whose email slot is
// a capturing adapter of the project's own (`custom`, so the store delivers). A shopper subscribes from a storefront
// origin the store allows, follows the confirmation's link, and is mailed once when the variant comes back, or each
// time its price falls below the last price the subscription was told; every email carries an unsubscribe link. Mail
// is read from the adapter the handler calls, rows from a second connection, events from the log.

export interface OpenKernel {
  configure: (config: NymbalConfig) => NymbalConfig
  appOptions: {
    adapters?: { email: EmailAdapter }
    relay?: { retryDelayMs?: number; now?: () => Date }
  }
  logger: Kernel['logger']
}

export interface AlertsSuiteOptions {
  /** A kernel on a database of its own, migrated to the newest migration. */
  open(opts: OpenKernel): Promise<Kernel>
  /** An empty database the suite migrates itself: a SQLite file path or a Postgres URL. */
  fresh(): Promise<string>
  propertyRuns: number
}

const SHOP_A = 'http://shop-a.test'
const SHOP_B = 'http://shop-b.test'
const ORIGINS = [SHOP_A, SHOP_B]
const SUBSCRIBE = '/api/alerts/subscribe'
const CONFIRM = '/api/alerts/confirm'
const UNSUBSCRIBE = '/api/alerts/unsubscribe'
const KIND = 'back_in_stock'
const CONFIRM_MAIL = 'alert-confirm'
const ALERT_MAIL = 'alert-back-in-stock'
const PRICE_DROP = 'price_drop'
const PRICE_CONFIRM_MAIL = 'alert-confirm-price-drop'
const PRICE_ALERT_MAIL = 'alert-price-drop'
const PRICE_CHANGED = 'product.variant_price_changed.v1'
/** The price-drop store's currency: no minor-unit digits, so an amount formatted as if in pence is plainly wrong. */
const PRICE_CURRENCY = 'JPY'
const TABLE = 'alert_subscriptions'

// ─── The store under test ─────────────────────────────────────────────────────────────────────────────────────────

interface Capture {
  adapter: EmailAdapter
  /** Accepted sends, in order. */
  sent: TransactionalEmail[]
  /** Every call, accepted or refused. */
  attempts: TransactionalEmail[]
  /** Address → how many more sends to it the adapter refuses. */
  refuse: Map<string, number>
  /**
   * Awaited inside each back-in-stock or price-drop send, before the adapter accepts it: what happens while that
   * row's alert is being sent.
   */
  onAlert: ((to: string) => Promise<void>) | null
}

function capture(): Capture {
  const sent: TransactionalEmail[] = []
  const attempts: TransactionalEmail[] = []
  const refuse = new Map<string, number>()
  const alertTemplates = new Set([ALERT_MAIL, PRICE_ALERT_MAIL])
  const hooks: Pick<Capture, 'onAlert'> = { onAlert: null }
  const adapter: EmailAdapter = {
    kind: 'email',
    providerName: 'alerts-capture',
    capabilities: () => ['transactional'],
    producesEvents: [],
    consumesEvents: [],
    initialize: async () => undefined,
    healthCheck: async () => ({ status: 'healthy' }),
    async sendTransactional(message) {
      attempts.push(message)
      if (hooks.onAlert !== null && alertTemplates.has(message.template)) {
        await hooks.onAlert(message.to)
      }
      const left = refuse.get(message.to) ?? 0
      if (left > 0) {
        refuse.set(message.to, left - 1)
        throw new Error(`the capture refuses ${message.to}`)
      }
      sent.push(message)
      return { messageId: `capture-${sent.length}`, accepted: true }
    },
    syncCustomerToList: async () => undefined,
    removeCustomerFromList: async () => undefined,
  }
  return {
    adapter,
    sent,
    attempts,
    refuse,
    get onAlert() {
      return hooks.onAlert
    },
    set onAlert(act) {
      hooks.onAlert = act
    },
  }
}

function alertsConfig(
  email: 'custom' | 'native',
  origins: string[],
  currency?: string,
  kitOrigins: string[] = [],
) {
  return (config: NymbalConfig): NymbalConfig =>
    ({
      ...config,
      ...(currency !== undefined && { store: { ...config.store, currency } }),
      commerce: {
        ...config.commerce,
        ...(email === 'custom' ? { email: { provider: 'custom' } } : {}),
      },
      http: { ...config.http, cors: { ...config.http.cors, allowedOrigins: origins, kitOrigins } },
      security: {
        ...config.security,
        // The suite subscribes many times from 127.0.0.1; the built-in bound is proven in the http package.
        rateLimit: {
          ...config.security.rateLimit,
          [SUBSCRIBE]: { requests: 100_000, window: '1m', action: 'block' },
        },
      },
    }) as NymbalConfig
}

interface Store {
  k: Kernel
  served: ServedKernel
  raw: RawReader
  mail: Capture
  /** The kernel's log lines at warn and above, as JSON. */
  logs: string[]
  base: string
  /** The CSRF pair a browser on the storefront holds. */
  csrf: Record<string, string>
  /** How far the relay's clock runs ahead of real time: moved past a retry's wait to let it run. */
  clock: { offset: number }
  close(): Promise<void>
}

/** The relay's wait before a retry, in a store opened with `retry`: a failed first delivery stays failed until the clock moves. */
const RETRY_DELAY_MS = 60_000
const DAY_MS = 24 * 60 * 60_000
const MINUTE_MS = 60_000
/** The relay's default. */
const MAX_ATTEMPTS = 5

async function openStore(
  options: AlertsSuiteOptions,
  opts: {
    email?: 'custom' | 'native'
    origins?: string[]
    kitOrigins?: string[]
    currency?: string
    retry?: boolean
  } = {},
): Promise<Store> {
  const mail = capture()
  const logs: string[] = []
  const clock = { offset: 0 }
  const logger = createLogger({
    pretty: false,
    level: 'warn',
    destination: { write: (line: string) => void logs.push(line) },
  })
  const email = opts.email ?? 'custom'
  const k = await options.open({
    configure: alertsConfig(email, opts.origins ?? ORIGINS, opts.currency, opts.kitOrigins),
    appOptions: {
      ...(email === 'custom' && { adapters: { email: mail.adapter } }),
      ...(opts.retry === true && {
        relay: {
          retryDelayMs: RETRY_DELAY_MS,
          now: () => new Date(Date.now() + clock.offset),
        },
      }),
    },
    logger,
  })
  // The logger createApp made of the one above, as `nymbal start` hands it to its HTTP server.
  const served = await serveKernel({ ...k, logger: k.app.platform.logger })
  const shop = await primedShopper(served.baseUrl)
  const token = shop.jar.get('nymbal.csrf')!
  const raw = openRaw(k.dialect, k.target)
  return {
    k,
    served,
    raw,
    mail,
    logs,
    base: served.baseUrl,
    csrf: { cookie: `nymbal.csrf=${token}`, 'x-csrf-token': token },
    clock,
    async close() {
      await raw.close()
      await served.stop()
    },
  }
}

// ─── HTTP ─────────────────────────────────────────────────────────────────────────────────────────────────────────

interface Answer {
  status: number
  text: string
  headers: Headers
  body: { data?: Record<string, unknown>; error?: { code: string; message: string } }
}

async function post(
  base: string,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Answer> {
  const res = await fetch(new URL(path, base), {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
  const text = await res.text()
  let parsed: Answer['body'] = {}
  try {
    parsed = text === '' ? {} : (JSON.parse(text) as Answer['body'])
  } catch {
    // A non-JSON answer (a 404 page) leaves the body empty; the status says what happened.
  }
  return { status: res.status, text, headers: res.headers, body: parsed }
}

function subscribe(
  s: Store,
  email: string,
  variantId: string,
  origin: string | null = SHOP_A,
  kind: string = KIND,
): Promise<Answer> {
  return post(
    s.base,
    SUBSCRIBE,
    { email, variantId, kind },
    { ...s.csrf, ...(origin === null ? {} : { origin }) },
  )
}

/** Confirm and unsubscribe as a template page's server calls them: no cookie, no CSRF pair, the token the credential. */
const confirm = (s: Store, token: string): Promise<Answer> => post(s.base, CONFIRM, { token })
const unsubscribe = (s: Store, token: string): Promise<Answer> =>
  post(s.base, UNSUBSCRIBE, { token })

/** What an answer said: its data's status, or its error code. */
const said = (a: Answer): unknown => a.body.data?.['status'] ?? a.body.error?.code ?? a.text

/** A subscribe the store accepts; the journey depends on it. */
async function subscribed(
  s: Store,
  email: string,
  variantId: string,
  origin: string = SHOP_A,
  kind: string = KIND,
): Promise<void> {
  const res = await subscribe(s, email, variantId, origin, kind)
  expect(res.status, `subscribe ${email} (${kind}): ${res.text.slice(0, 300)}`).toBe(202)
}

// ─── Rows, events and mail ────────────────────────────────────────────────────────────────────────────────────────

interface Row {
  id: string
  email: string
  kind: string
  variant_id: string
  product_id: string
  status: string
  confirm_token: string
  unsubscribe_token: string
  origin: string
  baseline_price_minor: number | string | null
  updated_at: unknown
}

const norm = (email: string): string => email.trim().toLowerCase()

function rowsWhere(s: Store, where: string, params: unknown[]): Promise<Row[]> {
  return s.raw.rows<Row>(
    `SELECT id, email, kind, variant_id, product_id, status, confirm_token, unsubscribe_token, origin,
            baseline_price_minor, updated_at
       FROM ${TABLE} WHERE ${where}`,
    params,
  )
}

const rowsFor = (s: Store, email: string, variantId: string, kind = KIND): Promise<Row[]> =>
  rowsWhere(s, 'email = ? AND variant_id = ? AND kind = ?', [norm(email), variantId, kind])

/** The one row for an address, variant and kind; the test depends on it. */
async function rowOf(s: Store, email: string, variantId: string, kind = KIND): Promise<Row> {
  const rows = await rowsFor(s, email, variantId, kind)
  expect(rows.length, `${TABLE} ${kind} rows for ${norm(email)}`).toBe(1)
  return rows[0]!
}

/** A row's baseline as a number, whichever way the driver hands the integer back. */
const baselineOf = (row: Row): number | null =>
  row.baseline_price_minor === null ? null : Number(row.baseline_price_minor)

/** Every (email, variant, kind) the table holds more than once. */
function duplicates(s: Store): Promise<unknown[]> {
  return s.raw.rows(
    `SELECT email, variant_id, kind, count(*) AS n FROM ${TABLE} GROUP BY email, variant_id, kind HAVING count(*) > 1`,
  )
}

/** A timestamp column as an instant, whichever way the dialect and schema store it. */
function instant(value: unknown): number {
  if (value instanceof Date) return value.getTime()
  const n = typeof value === 'number' ? value : /^\d+$/.test(String(value)) ? Number(value) : NaN
  if (!Number.isNaN(n)) return n < 1e12 ? n * 1000 : n
  return Date.parse(String(value))
}

/** One write on a connection of its own (the raw reader is read-only). */
const write = (s: Store, sql: string, params: unknown[]): Promise<void> =>
  writeRaw(s.k, sql, params)

const LONG_AGO = Date.parse('2001-01-01T00:00:00.000Z')

/** Sets a row's updated_at to 2001, in the representation the column already holds, and returns that instant. */
async function backdate(s: Store, row: Row): Promise<number> {
  const current = row.updated_at
  const old = new Date(LONG_AGO)
  const value =
    current instanceof Date
      ? old
      : typeof current === 'number'
        ? current < 1e12
          ? Math.floor(LONG_AGO / 1000)
          : LONG_AGO
        : old.toISOString()
  await write(s, `UPDATE ${TABLE} SET updated_at = ? WHERE id = ?`, [value, row.id])
  return LONG_AGO
}

/** Moves a row's last confirmation `ms` into the past: the clock as the confirmation throttle reads it. */
async function confirmationSentAgo(s: Store, rowId: string, ms: number): Promise<void> {
  await write(s, `UPDATE ${TABLE} SET confirmation_sent_at = ? WHERE id = ?`, [
    new Date(Date.now() - ms).toISOString(),
    rowId,
  ])
}

/** What a subscribe answer shows a caller, less the headers that differ per request. */
const answerShape = (a: Answer) => ({
  status: a.status,
  text: a.text,
  headers: Object.fromEntries(
    [...a.headers.entries()].filter(
      ([name]) =>
        !['date', 'x-request-id', 'x-correlation-id'].includes(name) && !/rate-?limit/i.test(name),
    ),
  ),
})

/** The alert events of `type` a row has in the log since `afterSeq`. */
async function alertEventsOf(
  s: Store,
  type: string,
  rowId: string,
  afterSeq: number,
): Promise<number> {
  return (await eventRows(s.raw, 'seq > ? AND type = ?', [afterSeq, type])).filter(
    (e) => (e.envelope.payload as { subscriptionId?: string }).subscriptionId === rowId,
  ).length
}

/** Waits until the outbox has handed every event to the bus, so every send that will happen has happened. */
async function delivered(s: Store): Promise<void> {
  await vi.waitFor(
    async () => {
      const open = (await eventRows(s.raw)).filter((r) => r.deliveredAt == null && r.deadAt == null)
      expect(open.map((r) => r.type)).toEqual([])
    },
    { timeout: 10_000, interval: 20 },
  )
}

/** The pass in flight and the one it asked for have finished; an event waiting out its retry delay is still waiting. */
async function settled(s: Store): Promise<void> {
  await s.k.app.relay.drain()
  await s.k.app.relay.drain()
}

/** The relay's clock moved past every wait, then a drain: each failed event is tried once more. */
async function retried(s: Store): Promise<void> {
  s.clock.offset += DAY_MS
  await settled(s)
}

/** The one event of `type` for the variant appended since `afterSeq`; the test depends on it. */
async function triggerOf(s: Store, type: string, variantId: string, afterSeq: number) {
  const rows = (await eventRows(s.raw, 'seq > ? AND type = ?', [afterSeq, type])).filter(
    (e) => (e.envelope.payload as { variantId?: string }).variantId === variantId,
  )
  expect(rows.length, `${type} events for ${variantId}`).toBe(1)
  return rows[0]!
}

/** Where an event is in its delivery: [attempts, delivered, dead]. */
async function deliveryOf(s: Store, id: string): Promise<[number, boolean, boolean]> {
  const [row] = await eventRows(s.raw, 'id = ?', [id])
  return [row!.attempts, row!.deliveredAt != null, row!.deadAt != null]
}

/** How many alert.sent.v1 events name each row and the trigger. */
async function sentPerRow(s: Store, rowIds: string[], triggerId: string): Promise<number[]> {
  const sent = (await eventRows(s.raw, 'type = ?', ['alert.sent.v1'])).map(
    (e) => e.envelope.payload as { subscriptionId?: string; triggerEventId?: string },
  )
  return rowIds.map(
    (id) => sent.filter((p) => p.subscriptionId === id && p.triggerEventId === triggerId).length,
  )
}

async function lastSeq(s: Store): Promise<number> {
  const [row] = await s.raw.rows<{ n: number | string | null }>('SELECT max(seq) AS n FROM events')
  return Number(row?.n ?? 0)
}

const mailsTo = (s: Store, email: string, template?: string): TransactionalEmail[] =>
  s.mail.sent.filter(
    (m) => m.to === norm(email) && (template === undefined || m.template === template),
  )

/** A link's origin and token; the link must be to `path`. */
function link(value: unknown, path: string): { origin: string; token: string } {
  const url = new URL(String(value))
  expect(url.pathname, String(value)).toBe(path)
  return { origin: url.origin, token: url.searchParams.get('token') ?? '' }
}

/** The tokens of the newest confirmation to an address. */
function latestConfirmation(
  s: Store,
  email: string,
  template: string = CONFIRM_MAIL,
): { confirm: string; unsubscribe: string } {
  const mails = mailsTo(s, email, template)
  expect(mails.length, `confirmations to ${norm(email)}`).toBeGreaterThan(0)
  const last = mails.at(-1)!
  return {
    confirm: link(last.vars['confirmUrl'], '/alerts/confirm').token,
    unsubscribe: link(last.vars['unsubscribeUrl'], '/alerts/unsubscribe').token,
  }
}

const unknownToken = (): string => randomBytes(32).toString('base64url')
const freshEmail = (role: string): string => `${role}-${randomUUID()}@alerts.test`

/** A fresh address of exactly `length` characters, its domain padded with labels of at most 63. */
function freshEmailOfLength(role: string, length: number): string {
  const [local, domain] = freshEmail(role).split('@') as [string, string]
  let host = domain
  let room = length - local.length - 1 - host.length
  while (room > 0) {
    const label = room > 64 ? (room === 65 ? 62 : 63) : room - 1
    host = `${'x'.repeat(label)}.${host}`
    room = length - local.length - 1 - host.length
  }
  return `${local}@${host}`
}

interface Seeded {
  productId: string
  variantId: string
  slug: string
  name: string
}

async function seedProduct(k: Kernel, stock: number): Promise<Seeded> {
  const tag = randomUUID().slice(0, 8)
  const name = `Alert Widget ${tag}`
  const slug = `alert-${tag}`
  const product = await k.services.product.create({
    slug,
    name,
    description: '',
    status: 'active',
    variants: [
      {
        sku: `ALERT-${tag}`,
        name: 'Default',
        priceMinor: 1500,
        stock,
        lowStockThreshold: 0,
        options: [],
      },
    ],
  })
  return { productId: product.id, variantId: product.variants[0]!.id, slug, name }
}

/** Subscribed, delivered and confirmed: an active row. */
async function activate(
  s: Store,
  email: string,
  variantId: string,
  origin = SHOP_A,
): Promise<void> {
  await subscribed(s, email, variantId, origin)
  await delivered(s)
  const res = await confirm(s, latestConfirmation(s, email).confirm)
  expect(res.status, `confirm ${email}: ${res.text.slice(0, 300)}`).toBe(200)
  await delivered(s)
}

async function restock(s: Store, variantId: string, delta: number): Promise<void> {
  await s.k.services.inventory.adjustStock(variantId, delta, 'manual', 'alerts-suite')
}

/** Subscribed for a price drop, delivered and confirmed: an active price-drop row. */
async function activatePriceDrop(
  s: Store,
  email: string,
  variantId: string,
  origin = SHOP_A,
): Promise<void> {
  await subscribed(s, email, variantId, origin, PRICE_DROP)
  await delivered(s)
  const res = await confirm(s, latestConfirmation(s, email, PRICE_CONFIRM_MAIL).confirm)
  expect(res.status, `confirm ${email}: ${res.text.slice(0, 300)}`).toBe(200)
  await delivered(s)
}

/** The variant's price set through the product command, as the admin's save sets it. */
async function reprice(s: Store, p: Seeded, priceMinor: number): Promise<void> {
  await s.k.services.product.update(p.productId, {
    variants: [{ id: p.variantId, priceMinor }],
  })
}

/** An amount in minor units as money in `currency`, independently of the kernel's formatter. */
function money(minor: number, currency: string): string {
  return new Intl.NumberFormat('en-GB', { style: 'currency', currency }).format(
    minor / 10 ** currencyExponent(currency),
  )
}

/** The price events the log holds for a variant, by id. */
async function priceEventIds(s: Store, variantId: string): Promise<string[]> {
  return (await eventRows(s.raw, 'type = ?', [PRICE_CHANGED]))
    .filter((e) => (e.envelope.payload as { variantId?: string }).variantId === variantId)
    .map((e) => e.id)
}

// ─── Addresses that differ only in case and spaces ────────────────────────────────────────────────────────────────

type Form = { left: number; right: number; pattern: 'upper' | 'alternate' | 'first' }

const arbForm: fc.Arbitrary<Form> = fc.record({
  left: fc.integer({ min: 1, max: 3 }),
  right: fc.integer({ min: 0, max: 3 }),
  pattern: fc.constantFrom('upper', 'alternate', 'first'),
})

function vary(email: string, form: Form): string {
  const cased =
    form.pattern === 'upper'
      ? email.toUpperCase()
      : form.pattern === 'first'
        ? email.charAt(0).toUpperCase() + email.slice(1)
        : [...email].map((c, i) => (i % 2 === 0 ? c.toUpperCase() : c)).join('')
  return `${' '.repeat(form.left)}${cased}${' '.repeat(form.right)}`
}

// ─── The model: subscribe, confirm, unsubscribe, and one alert per activation ────────────────────────────────────────

type State = 'none' | 'pending' | 'active' | 'unsubscribed' | 'fired'

type Op =
  | { kind: 'subscribe'; who: number; form: Form | null; origin: number }
  | { kind: 'burst'; who: number; k: number }
  | { kind: 'confirm'; who: number }
  | { kind: 'unsubscribe'; who: number }
  | { kind: 'restock'; delta: number }
  | { kind: 'sellout' }
  | { kind: 'lapse'; who: number }

interface Shopper {
  email: string
  state: State
  origin: string | null
  confirmations: number
  /** Whether the row's last confirmation is younger than the confirmation interval. */
  recent: boolean
  /** The origin of each alert sent, in order. */
  alerts: string[]
}

/**
 * The confirmation rule: a new row, or one reissued from `unsubscribed` or `fired`, is sent one confirmation (its
 * link is new); a `pending` row is sent one only when its last is at least the interval old; an `active` row none. A
 * burst of concurrent identical subscribes counts once.
 */
function confirmationOwed(p: { state: State; recent: boolean }): boolean {
  if (p.state === 'active') return false
  return p.state !== 'pending' || !p.recent
}

/** The interval passes for a row: its last confirmation is backdated a long way. */
async function lapse(s: Store, email: string, variantId: string, kind: string): Promise<boolean> {
  const rows = await rowsFor(s, email, variantId, kind)
  if (rows.length === 0) return false
  await confirmationSentAgo(s, rows[0]!.id, Date.now() - LONG_AGO)
  return true
}

const PEOPLE = 3

const arbWho = fc.integer({ min: 0, max: PEOPLE - 1 })
const arbSubscribe = fc.record({
  kind: fc.constant('subscribe' as const),
  who: arbWho,
  form: fc.option(arbForm, { nil: null }),
  origin: fc.integer({ min: 0, max: ORIGINS.length - 1 }),
})
const arbConfirm = fc.record({ kind: fc.constant('confirm' as const), who: arbWho })
const arbUnsubscribe = fc.record({ kind: fc.constant('unsubscribe' as const), who: arbWho })
const arbRestock = fc.record({
  kind: fc.constant('restock' as const),
  delta: fc.integer({ min: 1, max: 3 }),
})
const arbSellout = fc.constant({ kind: 'sellout' as const })
const arbLapse = fc.record({ kind: fc.constant('lapse' as const), who: arbWho })

class Machine {
  readonly people: Shopper[]
  stock = 0

  constructor(
    readonly s: Store,
    readonly product: Seeded,
  ) {
    const tag = randomUUID().slice(0, 8)
    this.people = Array.from({ length: PEOPLE }, (_, i) => ({
      email: `shopper${i}-${tag}@alerts.test`,
      state: 'none' as State,
      origin: null,
      confirmations: 0,
      recent: false,
      alerts: [],
    }))
  }

  async apply(op: Op): Promise<void> {
    const { s, product } = this
    if (op.kind === 'subscribe' || op.kind === 'burst') {
      const p = this.people[op.who]!
      const origin = op.kind === 'subscribe' ? ORIGINS[op.origin]! : SHOP_A
      const email = op.kind === 'subscribe' && op.form !== null ? vary(p.email, op.form) : p.email
      const k = op.kind === 'burst' ? op.k : 1
      const answers = await Promise.all(
        Array.from({ length: k }, () => subscribe(s, email, product.variantId, origin)),
      )
      expect(
        answers.map((a) => [a.status, said(a)]),
        `${JSON.stringify(op)}: ${answers[0]?.text}`,
      ).toEqual(answers.map(() => [202, 'pending']))
      if (p.state !== 'active') {
        if (confirmationOwed(p)) {
          p.confirmations += 1
          p.recent = true
        }
        p.state = 'pending'
        p.origin = origin
      }
    } else if (op.kind === 'lapse') {
      const p = this.people[op.who]!
      if (await lapse(s, p.email, product.variantId, KIND)) p.recent = false
    } else if (op.kind === 'confirm') {
      const p = this.people[op.who]!
      if (mailsTo(s, p.email, CONFIRM_MAIL).length === 0) return
      const res = await confirm(s, latestConfirmation(s, p.email).confirm)
      const accepted = p.state === 'pending' || p.state === 'active'
      expect([res.status, said(res)], JSON.stringify(op)).toEqual(
        accepted ? [200, 'active'] : [404, 'alerts.link_invalid'],
      )
      if (accepted) p.state = 'active'
    } else if (op.kind === 'unsubscribe') {
      const p = this.people[op.who]!
      const last = mailsTo(s, p.email).at(-1)
      if (last === undefined) return
      const res = await unsubscribe(
        s,
        link(last.vars['unsubscribeUrl'], '/alerts/unsubscribe').token,
      )
      expect([res.status, said(res)], JSON.stringify(op)).toEqual([200, 'unsubscribed'])
      p.state = 'unsubscribed'
    } else if (op.kind === 'restock') {
      if (this.stock === 0) {
        for (const p of this.people) {
          if (p.state !== 'active') continue
          p.alerts.push(p.origin!)
          p.state = 'fired'
        }
      }
      await restock(s, product.variantId, op.delta)
      this.stock += op.delta
    } else if (this.stock > 0) {
      await restock(s, product.variantId, -this.stock)
      this.stock = 0
    }
    await delivered(s)
  }
}

// ─── The model: price-drop subscriptions and the baseline rule ──────────────────────────────────────────────────────

type PriceOp =
  | { kind: 'subscribe'; who: number; origin: number }
  | { kind: 'confirm'; who: number }
  | { kind: 'unsubscribe'; who: number }
  | { kind: 'price'; move: 'up' | 'down' | 'equal'; step: number }
  | { kind: 'lapse'; who: number }

interface Watcher {
  email: string
  state: Exclude<State, 'fired'>
  origin: string | null
  /** The price the row was last told, or saw when it subscribed. */
  baseline: number | null
  confirmations: number
  /** Whether the row's last confirmation is younger than the confirmation interval. */
  recent: boolean
  /** Each alert sent: the old and new price, and the origin its links are at. */
  alerts: Array<{ previous: number; price: number; origin: string }>
}

const arbPriceSubscribe = fc.record({
  kind: fc.constant('subscribe' as const),
  who: arbWho,
  origin: fc.integer({ min: 0, max: ORIGINS.length - 1 }),
})
const arbPrice = fc.record({
  kind: fc.constant('price' as const),
  move: fc.constantFrom('up' as const, 'down' as const, 'equal' as const),
  step: fc.integer({ min: 1, max: 400 }),
})

class PriceMachine {
  readonly people: Watcher[]
  price: number

  constructor(
    readonly s: Store,
    readonly product: Seeded,
    startPrice: number,
  ) {
    const tag = randomUUID().slice(0, 8)
    this.price = startPrice
    this.people = Array.from({ length: PEOPLE }, (_, i) => ({
      email: `watcher${i}-${tag}@alerts.test`,
      state: 'none' as const,
      origin: null,
      baseline: null,
      confirmations: 0,
      recent: false,
      alerts: [],
    }))
  }

  async apply(op: PriceOp): Promise<void> {
    const { s, product } = this
    if (op.kind === 'subscribe') {
      const p = this.people[op.who]!
      const origin = ORIGINS[op.origin]!
      const res = await subscribe(s, p.email, product.variantId, origin, PRICE_DROP)
      expect([res.status, said(res)], `${JSON.stringify(op)}: ${res.text.slice(0, 300)}`).toEqual([
        202,
        'pending',
      ])
      if (p.state !== 'active') {
        if (p.state === 'none' || p.state === 'unsubscribed') p.baseline = this.price
        if (confirmationOwed(p)) {
          p.confirmations += 1
          p.recent = true
        }
        p.state = 'pending'
        p.origin = origin
      }
    } else if (op.kind === 'lapse') {
      const p = this.people[op.who]!
      if (await lapse(s, p.email, product.variantId, PRICE_DROP)) p.recent = false
    } else if (op.kind === 'confirm') {
      const p = this.people[op.who]!
      if (mailsTo(s, p.email, PRICE_CONFIRM_MAIL).length === 0) return
      const res = await confirm(s, latestConfirmation(s, p.email, PRICE_CONFIRM_MAIL).confirm)
      const accepted = p.state === 'pending' || p.state === 'active'
      expect([res.status, said(res)], JSON.stringify(op)).toEqual(
        accepted ? [200, 'active'] : [404, 'alerts.link_invalid'],
      )
      if (accepted) p.state = 'active'
    } else if (op.kind === 'unsubscribe') {
      const p = this.people[op.who]!
      const last = mailsTo(s, p.email).at(-1)
      if (last === undefined) return
      const res = await unsubscribe(
        s,
        link(last.vars['unsubscribeUrl'], '/alerts/unsubscribe').token,
      )
      expect([res.status, said(res)], JSON.stringify(op)).toEqual([200, 'unsubscribed'])
      p.state = 'unsubscribed'
    } else {
      const next =
        op.move === 'up'
          ? this.price + op.step
          : op.move === 'down'
            ? Math.max(0, this.price - op.step)
            : this.price
      if (next !== this.price) {
        for (const p of this.people) {
          if (p.state !== 'active' || p.baseline === null) continue
          if (next < this.price && next < p.baseline) {
            p.alerts.push({ previous: p.baseline, price: next, origin: p.origin! })
            p.baseline = next
          }
        }
      }
      await reprice(s, product, next)
      this.price = next
    }
    await delivered(s)
  }
}

// ─── The migration ────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * A copy of the migrations folder holding every migration before the first one that mentions the alerts table: the
 * schema as it stood before this feature, whatever number its migration takes.
 */
function migrationsBeforeAlerts(dialect: Dialect): { root: string; drop(): void } {
  return migrationsCopy(dialect, (entries, from) => {
    const first = entries.findIndex((entry) =>
      readFileSync(join(from, `${entry.tag}.sql`), 'utf8').includes(TABLE),
    )
    return first === -1 ? entries : entries.slice(0, first)
  })
}

/** A copy of the migrations folder holding every migration numbered up to `last` (`'0019'`). */
function migrationsThrough(dialect: Dialect, last: string): { root: string; drop(): void } {
  return migrationsCopy(dialect, (entries) => entries.filter((e) => e.tag.slice(0, 4) <= last))
}

type JournalEntry = { idx: number; tag: string }

function migrationsCopy(
  dialect: Dialect,
  pick: (entries: JournalEntry[], from: string) => JournalEntry[],
): { root: string; drop(): void } {
  const root = mkdtempSync(join(tmpdir(), 'alerts-migrations-'))
  const from = join(MIGRATIONS_ROOT, dialect)
  const to = join(root, dialect)
  mkdirSync(join(to, 'meta'), { recursive: true })
  const journal = JSON.parse(readFileSync(join(from, 'meta', '_journal.json'), 'utf8')) as {
    entries: JournalEntry[]
  }
  journal.entries = pick(journal.entries, from)
  for (const entry of journal.entries) {
    cpSync(join(from, `${entry.tag}.sql`), join(to, `${entry.tag}.sql`))
  }
  writeFileSync(join(to, 'meta', '_journal.json'), JSON.stringify(journal))
  return { root, drop: () => rmSync(root, { recursive: true, force: true }) }
}

function storageOf(dialect: Dialect, target: string) {
  return dialect === 'sqlite' ? { sqlitePath: target } : { postgresUrl: target }
}

async function migrate(dialect: Dialect, target: string, root: string): Promise<void> {
  const store = createCommandStore(kernelConfig(dialect), storageOf(dialect, target))
  try {
    await runMigrations(store, { migrationsRoot: root })
  } finally {
    await store.close()
  }
}

/**
 * A product with two variants, written in SQL: today's repositories read and write columns a later migration adds, so
 * they cannot write the schema as it stood before this one.
 */
async function seedAt(dialect: Dialect, target: string): Promise<void> {
  const tag = randomUUID().slice(0, 8)
  const productId = randomUUID()
  const now = new Date().toISOString()
  await writeUnserved(
    dialect,
    target,
    'INSERT INTO products (id, slug, name, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    [productId, `before-alerts-${tag}`, 'Before Alerts', 'active', now, now],
  )
  for (const [i, [name, stock]] of (
    [
      ['One', 0],
      ['Two', 4],
    ] as const
  ).entries()) {
    await writeUnserved(
      dialect,
      target,
      'INSERT INTO variants (id, product_id, sku, name, price_minor, stock, created_at, updated_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [randomUUID(), productId, `BA-${i + 1}-${tag}`, name, 900, stock, now, now],
    )
  }
}

/** Every table and its row count, on a connection of its own. */
async function tableCounts(raw: RawReader, dialect: Dialect): Promise<Record<string, number>> {
  const names =
    dialect === 'sqlite'
      ? await raw.rows<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '__drizzle%'",
        )
      : await raw.rows<{ name: string }>(
          "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'",
        )
  const counts: Record<string, number> = {}
  for (const { name } of names) counts[name] = await raw.count(`"${name}"`)
  return counts
}

/** A column's declared type on the alerts table, lower-cased; null when there is no such column. */
async function columnTypeOf(
  raw: RawReader,
  dialect: Dialect,
  column: string,
): Promise<string | null> {
  const rows =
    dialect === 'sqlite'
      ? await raw.rows<{ type: string }>(
          `SELECT type FROM pragma_table_info('${TABLE}') WHERE name = ?`,
          [column],
        )
      : await raw.rows<{ type: string }>(
          'SELECT data_type AS type FROM information_schema.columns WHERE table_name = ? AND column_name = ?',
          [TABLE, column],
        )
  return rows[0] === undefined ? null : rows[0].type.toLowerCase()
}

async function columnsOf(raw: RawReader, dialect: Dialect): Promise<string[]> {
  const rows =
    dialect === 'sqlite'
      ? await raw.rows<{ name: string }>(`SELECT name FROM pragma_table_info('${TABLE}')`)
      : await raw.rows<{ name: string }>(
          'SELECT column_name AS name FROM information_schema.columns WHERE table_name = ?',
          [TABLE],
        )
  return rows.map((r) => r.name).sort()
}

/** Each index on the table as its columns in order, and whether it is unique; the primary key left out. */
async function indexesOf(
  raw: RawReader,
  dialect: Dialect,
): Promise<Array<{ columns: string[]; unique: boolean }>> {
  if (dialect === 'sqlite') {
    const list = await raw.rows<{ name: string; unique: number; origin: string }>(
      `SELECT name, "unique", origin FROM pragma_index_list('${TABLE}')`,
    )
    const out: Array<{ columns: string[]; unique: boolean }> = []
    for (const index of list.filter((i) => i.origin !== 'pk')) {
      const cols = await raw.rows<{ name: string }>(
        `SELECT name FROM pragma_index_info('${index.name}') ORDER BY seqno`,
      )
      out.push({ columns: cols.map((c) => c.name), unique: Number(index.unique) === 1 })
    }
    return out
  }
  const defs = await raw.rows<{ indexdef: string }>(
    'SELECT indexdef FROM pg_indexes WHERE tablename = ?',
    [TABLE],
  )
  return defs
    .filter((d) => !/_pkey\b/.test(d.indexdef))
    .map((d) => ({
      unique: /^CREATE UNIQUE INDEX/i.test(d.indexdef),
      columns: /\(([^)]*)\)/
        .exec(d.indexdef)![1]!
        .split(',')
        .map((c) => c.trim().replace(/"/g, '')),
    }))
}

const sortedIndexes = (indexes: Array<{ columns: string[]; unique: boolean }>): string[] =>
  indexes.map((i) => `${i.unique ? 'unique ' : ''}(${i.columns.join(', ')})`).sort()

// ─── The suite ────────────────────────────────────────────────────────────────────────────────────────────────────

export function alertsSuite(dialect: Dialect, options: AlertsSuiteOptions): void {
  describe(`alerts: subscribe, confirm, unsubscribe and the tokens (${dialect})`, () => {
    let s: Store

    beforeAll(async () => {
      s = await openStore(options)
    }, 60_000)

    afterAll(async () => {
      await s?.close()
    })

    it('AC-2: a subscribe from an allowed Origin answers 202 pending, writes one pending row and one alert.requested.v1, and sends one alert-confirm whose links are at that origin; the row’s two tokens differ and no event carries the address or a token', async () => {
      const p = await seedProduct(s.k, 0)
      const email = freshEmail('ac2')

      const res = await subscribe(s, email, p.variantId, SHOP_B)
      expect(res.status, res.text.slice(0, 300)).toBe(202)
      expect(res.body).toEqual({ data: { status: 'pending' } })
      await delivered(s)

      const row = await rowOf(s, email, p.variantId)
      expect({
        status: row.status,
        kind: row.kind,
        productId: row.product_id,
        origin: row.origin,
      }).toEqual({
        status: 'pending',
        kind: KIND,
        productId: p.productId,
        origin: SHOP_B,
      })
      expect(row.confirm_token).not.toBe(row.unsubscribe_token)

      const requested = (await eventRows(s.raw, 'type = ?', ['alert.requested.v1'])).filter(
        (e) => (e.envelope.payload as { subscriptionId?: string }).subscriptionId === row.id,
      )
      expect(requested.map((e) => e.envelope.payload)).toEqual([
        { subscriptionId: row.id, kind: KIND, variantId: p.variantId, productId: p.productId },
      ])

      const mails = mailsTo(s, email)
      expect(mails.map((m) => m.template)).toEqual([CONFIRM_MAIL])
      const vars = mails[0]!.vars
      expect(link(vars['confirmUrl'], '/alerts/confirm')).toEqual({
        origin: SHOP_B,
        token: row.confirm_token,
      })
      expect(link(vars['unsubscribeUrl'], '/alerts/unsubscribe')).toEqual({
        origin: SHOP_B,
        token: row.unsubscribe_token,
      })
      expect(vars['productName']).toBe(p.name)

      const secrets = [norm(email), row.confirm_token, row.unsubscribe_token]
      const leaking = (await eventRows(s.raw))
        .map((e) => JSON.stringify(e.envelope))
        .filter((text) => secrets.some((secret) => text.includes(secret)))
      expect(leaking).toEqual([])
    })

    it('AC-2: confirm answers 200 active with the kind and product, and again 200; unsubscribe answers 200 unsubscribed, and again 200; confirm after unsubscribe answers 404 alerts.link_invalid', async () => {
      const p = await seedProduct(s.k, 0)
      const email = freshEmail('ac2-life')
      await subscribed(s, email, p.variantId)
      await delivered(s)
      const tokens = latestConfirmation(s, email)

      const first = await confirm(s, tokens.confirm)
      expect(first.status, first.text.slice(0, 300)).toBe(200)
      expect(first.body).toEqual({
        data: { status: 'active', kind: KIND, product: { name: p.name, slug: p.slug } },
      })

      const steps: Array<[string, () => Promise<Answer>]> = [
        ['confirm again', () => confirm(s, tokens.confirm)],
        ['unsubscribe', () => unsubscribe(s, tokens.unsubscribe)],
        ['unsubscribe again', () => unsubscribe(s, tokens.unsubscribe)],
        ['confirm after unsubscribe', () => confirm(s, tokens.confirm)],
      ]
      const seen: Array<[string, number, unknown, string]> = []
      for (const [step, act] of steps) {
        const answer = await act()
        seen.push([step, answer.status, said(answer), (await rowOf(s, email, p.variantId)).status])
      }
      expect(seen).toEqual([
        ['confirm again', 200, 'active', 'active'],
        ['unsubscribe', 200, 'unsubscribed', 'unsubscribed'],
        ['unsubscribe again', 200, 'unsubscribed', 'unsubscribed'],
        ['confirm after unsubscribe', 404, 'alerts.link_invalid', 'unsubscribed'],
      ])
    })

    it('AC-2: a confirm token posted to unsubscribe, an unsubscribe token posted to confirm, and an unknown token each answer 404 alerts.link_invalid; one row’s confirm token activates that row only', async () => {
      const p = await seedProduct(s.k, 0)
      const a = freshEmail('ac2-a')
      const b = freshEmail('ac2-b')
      await subscribed(s, a, p.variantId)
      await subscribed(s, b, p.variantId)
      await delivered(s)
      const ta = latestConfirmation(s, a)
      const stranger = unknownToken()

      const crossed = await Promise.all([
        unsubscribe(s, ta.confirm),
        confirm(s, ta.unsubscribe),
        confirm(s, stranger),
        unsubscribe(s, stranger),
      ])
      expect(crossed.map((r) => [r.status, said(r)])).toEqual(
        crossed.map(() => [404, 'alerts.link_invalid']),
      )
      expect((await rowOf(s, a, p.variantId)).status).toBe('pending')

      const own = await confirm(s, latestConfirmation(s, b).confirm)
      expect(own.status, own.text).toBe(200)
      expect([
        (await rowOf(s, a, p.variantId)).status,
        (await rowOf(s, b, p.variantId)).status,
      ]).toEqual(['pending', 'active'])
    })

    it('AC-2: after a resubscribe the row’s unsubscribe token is unchanged and still unsubscribes from the older email’s link; its confirm token is new, and the old one answers 404', async () => {
      const p = await seedProduct(s.k, 0)
      const email = freshEmail('ac2-again')
      await activate(s, email, p.variantId)
      const before = await rowOf(s, email, p.variantId)
      const older = latestConfirmation(s, email)
      const left = await unsubscribe(s, older.unsubscribe)
      expect(left.status, left.text).toBe(200)

      await subscribed(s, email, p.variantId)
      await delivered(s)
      const after = await rowOf(s, email, p.variantId)
      const newer = latestConfirmation(s, email)

      expect(after.id).toBe(before.id)
      expect(after.status).toBe('pending')
      expect(after.unsubscribe_token).toBe(before.unsubscribe_token)
      expect(newer.unsubscribe).toBe(older.unsubscribe)
      expect(after.confirm_token).not.toBe(before.confirm_token)
      expect(newer.confirm).toBe(after.confirm_token)

      const stale = await confirm(s, older.confirm)
      expect([stale.status, said(stale)]).toEqual([404, 'alerts.link_invalid'])
      expect((await rowOf(s, email, p.variantId)).status).toBe('pending')

      const fresh = await confirm(s, newer.confirm)
      expect([fresh.status, said(fresh)]).toEqual([200, 'active'])
      const viaOldLink = await unsubscribe(s, older.unsubscribe)
      expect([viaOldLink.status, said(viaOldLink)]).toEqual([200, 'unsubscribed'])
      expect((await rowOf(s, email, p.variantId)).status).toBe('unsubscribed')
    })

    it('AC-7: a repeat subscribe on a pending row inside the confirmation interval, from the same or another allowed origin, sends no confirmation, answers as the first subscribe did and logs alert.repeated.v1, not alert.requested.v1; the first confirmation’s link still activates the row', async () => {
      const p = await seedProduct(s.k, 0)
      const email = freshEmail('ac7-inside')
      const before = await lastSeq(s)
      const first = await subscribe(s, email, p.variantId, SHOP_A)
      await delivered(s)
      const row = await rowOf(s, email, p.variantId)
      const requestedFirst = await alertEventsOf(s, 'alert.requested.v1', row.id, before)
      const mark = await lastSeq(s)

      const repeats = [
        await subscribe(s, email, p.variantId, SHOP_A),
        await subscribe(s, email, p.variantId, SHOP_B),
      ]
      await delivered(s)

      expect(
        mailsTo(s, email, CONFIRM_MAIL).length,
        'confirmations after two repeats inside the interval',
      ).toBe(1)
      expect([first.status, said(first)]).toEqual([202, 'pending'])
      // CORS answers each request at its own origin; every other byte and header is the first answer's.
      const firstAt = (origin: string) => {
        const shape = answerShape(first)
        return { ...shape, headers: { ...shape.headers, 'access-control-allow-origin': origin } }
      }
      expect(repeats.map(answerShape)).toEqual([firstAt(SHOP_A), firstAt(SHOP_B)])
      expect({
        requested: await alertEventsOf(s, 'alert.requested.v1', row.id, mark),
        repeated: await alertEventsOf(s, 'alert.repeated.v1', row.id, mark),
      }).toEqual({ requested: 0, repeated: repeats.length })
      expect(requestedFirst).toBe(1)

      const confirmed = await confirm(s, latestConfirmation(s, email).confirm)
      expect([confirmed.status, said(confirmed)]).toEqual([200, 'active'])
      expect((await rowOf(s, email, p.variantId)).status).toBe('active')
    })

    it('AC-7: a repeat subscribe on a pending row whose last confirmation is 9 minutes old sends none; once it is 11 minutes old, past the 10-minute interval, a repeat from another allowed origin sends one confirmation whose links are at that origin, for the row’s same confirm token', async () => {
      const p = await seedProduct(s.k, 0)
      const email = freshEmail('ac7-past')
      await subscribed(s, email, p.variantId, SHOP_A)
      await delivered(s)
      const row = await rowOf(s, email, p.variantId)

      await confirmationSentAgo(s, row.id, 9 * MINUTE_MS)
      await subscribed(s, email, p.variantId, SHOP_B)
      await delivered(s)
      const inside = mailsTo(s, email, CONFIRM_MAIL).length

      await confirmationSentAgo(s, row.id, 11 * MINUTE_MS)
      await subscribed(s, email, p.variantId, SHOP_B)
      await delivered(s)
      const mails = mailsTo(s, email, CONFIRM_MAIL)

      expect(mails.length, 'confirmations after a repeat past the interval').toBe(inside + 1)
      expect(inside, 'confirmations after a repeat just inside the interval').toBe(1)
      const links = mails.map((m) => [
        link(m.vars['confirmUrl'], '/alerts/confirm'),
        link(m.vars['unsubscribeUrl'], '/alerts/unsubscribe').origin,
      ])
      const after = await rowOf(s, email, p.variantId)
      expect(links).toEqual([
        [{ origin: SHOP_A, token: after.confirm_token }, SHOP_A],
        [{ origin: SHOP_B, token: after.confirm_token }, SHOP_B],
      ])
      expect(after.origin).toBe(SHOP_B)
    })

    it('AC-2: a missing Origin, or one that is not exactly an allowed origin, answers 400 alerts.origin_not_allowed with no row and no mail', async () => {
      const p = await seedProduct(s.k, 0)
      const forged = [
        null,
        'http://evil.test',
        'https://shop-a.test',
        'http://shop-a.test:8080',
        'http://shop-a.test.evil.test',
        'null',
      ]
      const tried: Array<{ origin: string | null; email: string; answer: Answer }> = []
      for (const origin of forged) {
        const email = freshEmail('ac2-forged')
        tried.push({ origin, email, answer: await subscribe(s, email, p.variantId, origin) })
      }
      await delivered(s)

      expect(tried.map((t) => [t.origin, t.answer.status, said(t.answer)])).toEqual(
        forged.map((origin) => [origin, 400, 'alerts.origin_not_allowed']),
      )
      expect(await rowsWhere(s, 'variant_id = ?', [p.variantId])).toEqual([])
      expect(tried.flatMap((t) => mailsTo(s, t.email))).toEqual([])
    })

    it('AC-2: an unknown variant answers 404 alerts.variant_not_found, with no row and no mail', async () => {
      const ghost = randomUUID()
      const a = freshEmail('ac2-ghost')

      const unknown = await subscribe(s, a, ghost)
      await delivered(s)

      expect([unknown.status, said(unknown)]).toEqual([404, 'alerts.variant_not_found'])
      expect(await rowsWhere(s, 'variant_id = ?', [ghost])).toEqual([])
      expect(mailsTo(s, a)).toEqual([])
    })

    it('AC-2: an address of 255 characters or more answers 400 with no row and no mail, and one of 254 is accepted', async () => {
      const p = await seedProduct(s.k, 0)
      const longest = freshEmailOfLength('ac2-long', 254)
      const over = [freshEmailOfLength('ac2-long', 255), freshEmailOfLength('ac2-long', 3000)]
      expect([longest, ...over].map((email) => email.length)).toEqual([254, 255, 3000])

      const refused: Answer[] = []
      for (const email of over) refused.push(await subscribe(s, email, p.variantId))
      const accepted = await subscribe(s, longest, p.variantId)
      await delivered(s)

      expect(
        refused.map((a) => a.status),
        refused.map((a) => a.text.slice(0, 200)).join('\n'),
      ).toEqual([400, 400])
      expect(accepted.status, accepted.text.slice(0, 300)).toBe(202)
      expect((await rowsWhere(s, 'variant_id = ?', [p.variantId])).map((r) => r.email)).toEqual([
        longest,
      ])
      expect(over.flatMap((email) => mailsTo(s, email))).toEqual([])
    })

    it('AC-4: property: whether the address is a registered customer’s, unregistered, or has an active, pending or unsubscribed subscription, or differs only in case and spaces, subscribe answers the same status, body bytes and headers, and writes the row’s updated_at', async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.stringMatching(/^[a-z][a-z0-9]{0,10}$/),
          arbForm,
          async (local, form) => {
            const p = await seedProduct(s.k, 0)
            const tag = randomUUID().slice(0, 8)
            const addr = (role: string): string => `${local}.${role}.${tag}@alerts.test`
            const registered = addr('registered')
            await s.k.services.auth.register({
              email: registered,
              password: 'correct-horse-battery',
            })
            const active = addr('active')
            await activate(s, active, p.variantId)
            const pending = addr('pending')
            await subscribed(s, pending, p.variantId)
            const left = addr('unsubscribed')
            await subscribed(s, left, p.variantId)
            await delivered(s)
            const out = await unsubscribe(s, latestConfirmation(s, left).unsubscribe)
            expect(out.status, out.text).toBe(200)

            const backdated = new Map<string, number>()
            for (const email of [active, pending, left]) {
              backdated.set(email, await backdate(s, await rowOf(s, email, p.variantId)))
            }

            const cases: Array<[string, string]> = [
              ['registered', registered],
              ['registered, case and spaces', vary(registered, form)],
              ['unregistered', addr('unregistered')],
              ['active', active],
              ['active, case and spaces', vary(active, form)],
              ['pending', pending],
              ['unsubscribed', left],
            ]
            const answers: Array<{ label: string; answer: Answer }> = []
            for (const [label, email] of cases) {
              answers.push({ label, answer: await subscribe(s, email, p.variantId) })
            }
            await delivered(s)

            const shape = (a: Answer) => ({
              status: a.status,
              text: a.text,
              headers: Object.fromEntries(
                [...a.headers.entries()].filter(
                  ([name]) =>
                    !['date', 'x-request-id', 'x-correlation-id'].includes(name) &&
                    !/rate-?limit/i.test(name),
                ),
              ),
            })
            expect(answers[0]!.answer.status, answers[0]!.answer.text.slice(0, 300)).toBe(202)
            for (const { label, answer } of answers) {
              expect(shape(answer), label).toEqual(shape(answers[0]!.answer))
            }
            for (const [email, old] of backdated) {
              const row = await rowOf(s, email, p.variantId)
              expect(instant(row.updated_at), `${email}: updated_at`).toBeGreaterThan(old)
            }
            expect((await rowOf(s, active, p.variantId)).status).toBe('active')
          },
        ),
        { numRuns: options.propertyRuns },
      )
    }, 300_000)

    it('AC-8: property: over random sequences of subscribes (in case and space variants), k concurrent identical subscribes, confirms, unsubscribes, restock cycles and confirmation intervals passing, there is at most one row per address, variant and kind and every answer is 202 pending; a new row, or one reissued from unsubscribed or fired, is sent one confirmation (one for a k-burst); a repeat on a pending row is sent one only once its last is at least the interval old; an active row none', async () => {
      const arbBurst = fc.record({
        kind: fc.constant('burst' as const),
        who: arbWho,
        k: fc.integer({ min: 2, max: 5 }),
      })
      const arbCycle = fc.constant([
        { kind: 'restock' as const, delta: 1 },
        { kind: 'sellout' as const },
      ])
      const arbOps = fc
        .array(
          fc.oneof(
            arbSubscribe.map((op) => [op]),
            arbBurst.map((op) => [op]),
            arbConfirm.map((op) => [op]),
            arbUnsubscribe.map((op) => [op]),
            arbLapse.map((op) => [op]),
            arbCycle,
          ),
          { minLength: 1, maxLength: 8 },
        )
        .map((groups) => groups.flat() as Op[])
      await fc.assert(
        fc.asyncProperty(arbOps, async (ops) => {
          const m = new Machine(s, await seedProduct(s.k, 0))
          for (const op of ops) {
            await m.apply(op)
            const label = JSON.stringify(op)
            expect(await duplicates(s), label).toEqual([])
            const rows = await rowsWhere(s, 'variant_id = ?', [m.product.variantId])
            expect(Object.fromEntries(rows.map((r) => [r.email, r.status])), label).toEqual(
              Object.fromEntries(
                m.people.filter((p) => p.state !== 'none').map((p) => [p.email, p.state]),
              ),
            )
            expect(
              m.people.map((p) => mailsTo(s, p.email, CONFIRM_MAIL).length),
              `${label}: confirmations`,
            ).toEqual(m.people.map((p) => p.confirmations))
          }
        }),
        {
          numRuns: options.propertyRuns,
          examples: [
            [
              [
                { kind: 'burst', who: 1, k: 3 },
                { kind: 'subscribe', who: 0, form: null, origin: 0 },
                { kind: 'burst', who: 0, k: 3 },
                { kind: 'lapse', who: 0 },
                { kind: 'burst', who: 0, k: 2 },
                { kind: 'subscribe', who: 0, form: null, origin: 1 },
                { kind: 'confirm', who: 0 },
                { kind: 'burst', who: 0, k: 3 },
                { kind: 'restock', delta: 1 },
                { kind: 'sellout' },
                {
                  kind: 'subscribe',
                  who: 0,
                  form: { left: 2, right: 1, pattern: 'upper' },
                  origin: 1,
                },
                { kind: 'subscribe', who: 0, form: null, origin: 0 },
                { kind: 'unsubscribe', who: 0 },
                { kind: 'burst', who: 0, k: 2 },
              ],
            ],
          ],
        },
      )
    }, 300_000)
  })

  describe(`alerts: back in stock, once, row by row (${dialect})`, () => {
    let s: Store
    const twice = { on: true }

    beforeAll(async () => {
      s = await openStore(options, { retry: true })
      // At-least-once: while `twice.on`, the bus hands every event to the subscribers twice.
      const bus = s.k.eventBus
      const publish = bus.publish.bind(bus)
      bus.publish = async function <T>(event: NymbalEvent<T>): Promise<void> {
        await publish(event)
        if (twice.on) await publish(event)
      }
    }, 60_000)

    afterAll(async () => {
      await s?.close()
    })

    it('AC-6: property: with every event delivered twice, over random restocks, sell-outs and subscription states, the alerts sent equal the model: one per activation at the first restock, none to a pending, unsubscribed or fired row, each with the product link and the row’s unsubscribe link at its origin and one alert.sent.v1', async () => {
      twice.on = true
      const arbOps = fc.array(
        fc.oneof(arbSubscribe, arbConfirm, arbUnsubscribe, arbRestock, arbSellout),
        { minLength: 1, maxLength: 12 },
      ) as fc.Arbitrary<Op[]>
      await fc.assert(
        fc.asyncProperty(arbOps, async (ops) => {
          const m = new Machine(s, await seedProduct(s.k, 0))
          for (const op of ops) {
            await m.apply(op)
            const label = JSON.stringify(op)

            expect(
              m.people.map((p) =>
                mailsTo(s, p.email, ALERT_MAIL).map(
                  (mail) => link(mail.vars['productUrl'], `/product/${m.product.slug}`).origin,
                ),
              ),
              `${label}: alerts and their origins`,
            ).toEqual(m.people.map((p) => p.alerts))
            expect(
              m.people.flatMap((p) =>
                mailsTo(s, p.email).filter(
                  (mail) => ![CONFIRM_MAIL, ALERT_MAIL].includes(mail.template),
                ),
              ),
              label,
            ).toEqual([])

            const rows = await rowsWhere(s, 'variant_id = ?', [m.product.variantId])
            const restocks = (await eventRows(s.raw, 'type = ?', ['product.restocked.v1']))
              .filter(
                (e) =>
                  (e.envelope.payload as { variantId: string }).variantId === m.product.variantId,
              )
              .map((e) => e.id)
            const sent = (await eventRows(s.raw, 'type = ?', ['alert.sent.v1'])).map(
              (e) =>
                e.envelope.payload as {
                  subscriptionId: string
                  kind: string
                  triggerEventId: string
                },
            )
            for (const p of m.people) {
              const row = rows.find((r) => r.email === p.email)
              const alerts = mailsTo(s, p.email, ALERT_MAIL)
              for (const mail of alerts) {
                expect(link(mail.vars['unsubscribeUrl'], '/alerts/unsubscribe'), label).toEqual({
                  origin: link(mail.vars['productUrl'], `/product/${m.product.slug}`).origin,
                  token: row?.unsubscribe_token,
                })
              }
              const own = sent.filter((e) => e.subscriptionId === row?.id)
              expect(own.length, `${label}: alert.sent.v1 for ${p.email}`).toBe(alerts.length)
              for (const e of own) {
                expect(e.kind).toBe(KIND)
                expect(restocks, label).toContain(e.triggerEventId)
              }
            }
          }
        }),
        {
          numRuns: options.propertyRuns,
          examples: [
            [
              [
                { kind: 'subscribe', who: 0, form: null, origin: 1 },
                { kind: 'subscribe', who: 1, form: null, origin: 0 },
                { kind: 'confirm', who: 0 },
                { kind: 'restock', delta: 2 },
                { kind: 'sellout' },
                { kind: 'restock', delta: 1 },
                { kind: 'subscribe', who: 0, form: null, origin: 0 },
                { kind: 'confirm', who: 0 },
                { kind: 'sellout' },
                { kind: 'restock', delta: 1 },
              ],
            ],
          ],
        },
      )
    }, 300_000)

    it('AC-8: when the adapter refuses one address once, the first delivery mails and fires the other two active rows and leaves the restock undelivered with attempts 1; the retry mails the refused row once and the others nothing more, delivers the restock, and each row has one alert.sent.v1 for it', async () => {
      twice.on = false
      const p = await seedProduct(s.k, 0)
      const emails = ['ac8-a', 'ac8-bad', 'ac8-c'].map(freshEmail)
      const bad = emails[1]!
      for (const email of emails) await activate(s, email, p.variantId)
      const rowIds = await Promise.all(emails.map(async (e) => (await rowOf(s, e, p.variantId)).id))
      const tried = (email: string) =>
        s.mail.attempts.filter((m) => m.to === norm(email) && m.template === ALERT_MAIL).length
      const alerted = () => emails.map((e) => mailsTo(s, e, ALERT_MAIL).length)
      const statuses = () =>
        Promise.all(emails.map(async (e) => (await rowOf(s, e, p.variantId)).status))
      s.mail.refuse.set(norm(bad), 1)
      const before = await lastSeq(s)

      await restock(s, p.variantId, 1)
      await settled(s)

      const event = await triggerOf(s, 'product.restocked.v1', p.variantId, before)
      expect(alerted(), 'alerts after the first delivery').toEqual([1, 0, 1])
      expect(await statuses()).toEqual(['fired', 'active', 'fired'])
      expect(await deliveryOf(s, event.id), 'the restock after the first delivery').toEqual([
        1,
        false,
        false,
      ])

      await retried(s)

      expect(alerted(), 'alerts after the retry').toEqual([1, 1, 1])
      expect(tried(bad)).toBe(2)
      expect(await statuses()).toEqual(['fired', 'fired', 'fired'])
      expect(await deliveryOf(s, event.id), 'the restock after the retry').toEqual([1, true, false])
      expect(await sentPerRow(s, rowIds, event.id)).toEqual(alerted())
    })

    it('AC-8: when every attempted row is refused once, the first delivery mails nothing and leaves both rows active and the restock undelivered with attempts 1; the retry mails each row once, fires both and delivers the restock', async () => {
      twice.on = false
      const p = await seedProduct(s.k, 0)
      const emails = ['ac8-x', 'ac8-y'].map(freshEmail)
      for (const email of emails) await activate(s, email, p.variantId)
      for (const email of emails) s.mail.refuse.set(norm(email), 1)
      const alerted = () => emails.map((e) => mailsTo(s, e, ALERT_MAIL).length)
      const statuses = () =>
        Promise.all(emails.map(async (e) => (await rowOf(s, e, p.variantId)).status))
      const before = await lastSeq(s)

      await restock(s, p.variantId, 1)
      await settled(s)

      const event = await triggerOf(s, 'product.restocked.v1', p.variantId, before)
      expect(alerted()).toEqual([0, 0])
      expect(await statuses()).toEqual(['active', 'active'])
      expect(await deliveryOf(s, event.id)).toEqual([1, false, false])

      await retried(s)

      expect(alerted()).toEqual([1, 1])
      expect(await statuses()).toEqual(['fired', 'fired'])
      expect(await deliveryOf(s, event.id)).toEqual([1, true, false])
    })

    it(`AC-8: when the adapter refuses one address on every attempt, the other two are mailed once; the refused row is tried ${MAX_ATTEMPTS} times (maxAttempts) and stays active, the restock is dead and is tried no more; once the refusals end, the next restock mails that row once and the others nothing`, async () => {
      twice.on = false
      const p = await seedProduct(s.k, 0)
      const emails = ['ac8-p', 'ac8-refused', 'ac8-q'].map(freshEmail)
      const bad = emails[1]!
      for (const email of emails) await activate(s, email, p.variantId)
      s.mail.refuse.set(norm(bad), Number.POSITIVE_INFINITY)
      const tried = (email: string) =>
        s.mail.attempts.filter((m) => m.to === norm(email) && m.template === ALERT_MAIL).length
      const alerted = () => emails.map((e) => mailsTo(s, e, ALERT_MAIL).length)
      const before = await lastSeq(s)

      await restock(s, p.variantId, 1)
      await settled(s)
      const event = await triggerOf(s, 'product.restocked.v1', p.variantId, before)
      for (let attempt = 2; attempt <= MAX_ATTEMPTS + 2; attempt += 1) await retried(s)

      expect(tried(bad), 'sends to the refused address').toBe(MAX_ATTEMPTS)
      expect(alerted()).toEqual([1, 0, 1])
      expect((await rowOf(s, bad, p.variantId)).status).toBe('active')
      expect(await deliveryOf(s, event.id)).toEqual([MAX_ATTEMPTS, false, true])

      // Sold out and back again once the refusals have ended.
      s.mail.refuse.delete(norm(bad))
      await restock(s, p.variantId, -1)
      await restock(s, p.variantId, 1)
      await settled(s)

      expect(alerted()).toEqual([1, 1, 1])
      expect(tried(bad)).toBe(MAX_ATTEMPTS + 1)
      expect((await rowOf(s, bad, p.variantId)).status).toBe('fired')
    })

    it('AC-8: a confirmation the adapter refuses once is not sent by the first delivery, which leaves alert.requested.v1 undelivered with attempts 1, and is sent once by the retry, which delivers the event', async () => {
      twice.on = false
      const p = await seedProduct(s.k, 0)
      const email = freshEmail('ac8-confirm')
      s.mail.refuse.set(norm(email), 1)
      const before = await lastSeq(s)

      await subscribed(s, email, p.variantId)
      await settled(s)

      const [requested] = await eventRows(s.raw, 'seq > ? AND type = ?', [
        before,
        'alert.requested.v1',
      ])
      expect(mailsTo(s, email, CONFIRM_MAIL).length, 'confirmations after the refusal').toBe(0)
      expect(await deliveryOf(s, requested!.id)).toEqual([1, false, false])

      await retried(s)
      await retried(s)

      expect(mailsTo(s, email, CONFIRM_MAIL).length, 'confirmations after the retry').toBe(1)
      expect(await deliveryOf(s, requested!.id)).toEqual([1, true, false])
    })

    it('AC-7: a confirmation the adapter refused starts no interval: a repeat subscribe after the refusal sends one confirmation, and the refused event’s later retry sends none, so the address gets one in all and both events are delivered', async () => {
      twice.on = false
      const p = await seedProduct(s.k, 0)
      const email = freshEmail('ac7-refused')
      s.mail.refuse.set(norm(email), 1)
      const before = await lastSeq(s)
      const tried = () =>
        s.mail.attempts.filter((m) => m.to === norm(email) && m.template === CONFIRM_MAIL).length

      await subscribed(s, email, p.variantId)
      await settled(s)
      const refused = { tried: tried(), sent: mailsTo(s, email, CONFIRM_MAIL).length }

      await subscribed(s, email, p.variantId)
      await settled(s)
      const afterRepeat = mailsTo(s, email, CONFIRM_MAIL).length

      await retried(s)
      await retried(s)
      const requested = await eventRows(s.raw, 'seq > ? AND type = ?', [
        before,
        'alert.requested.v1',
      ])

      expect(refused, 'the first confirmation, refused').toEqual({ tried: 1, sent: 0 })
      expect(afterRepeat, 'confirmations after the repeat').toBe(refused.sent + 1)
      expect(mailsTo(s, email, CONFIRM_MAIL).length, 'confirmations after the retry').toBe(
        afterRepeat,
      )
      expect(
        requested.map((e) => [e.deliveredAt != null, e.deadAt != null]),
        'alert.requested.v1 for the first subscribe and for the repeat after the refusal',
      ).toEqual([
        [true, false],
        [true, false],
      ])
      const confirmed = await confirm(s, latestConfirmation(s, email).confirm)
      expect([confirmed.status, said(confirmed)]).toEqual([200, 'active'])
    })
  })

  describe(`alerts: price-drop subscriptions and their baseline (${dialect})`, () => {
    let s: Store

    beforeAll(async () => {
      s = await openStore(options)
    }, 60_000)

    afterAll(async () => {
      await s?.close()
    })

    it('AC-3: a price_drop subscribe answers 202 pending and writes one pending price_drop row whose baseline is the variant’s price at that moment', async () => {
      const p = await seedProduct(s.k, 4)
      await reprice(s, p, 1300)
      const email = freshEmail('ac3')

      const res = await subscribe(s, email, p.variantId, SHOP_A, PRICE_DROP)
      expect(res.status, res.text.slice(0, 300)).toBe(202)
      expect(res.body).toEqual({ data: { status: 'pending' } })
      await delivered(s)

      const served = (await s.k.services.product.getById(p.productId)).variants[0]!.priceMinor
      const row = await rowOf(s, email, p.variantId, PRICE_DROP)
      expect({ kind: row.kind, status: row.status, baseline: baselineOf(row) }).toEqual({
        kind: PRICE_DROP,
        status: 'pending',
        baseline: served,
      })
    })

    it('AC-3: a repeat subscribe on a pending or an active row leaves its baseline; after a price change and an unsubscribe, a resubscribe resets it to the price at that moment', async () => {
      const p = await seedProduct(s.k, 4)
      const email = freshEmail('ac3-again')
      const at = async () => baselineOf(await rowOf(s, email, p.variantId, PRICE_DROP))

      await subscribed(s, email, p.variantId, SHOP_A, PRICE_DROP)
      await delivered(s)
      const first = await at()
      expect(first, 'the baseline at the first subscribe').toBe(1500)

      await reprice(s, p, 1200)
      await subscribed(s, email, p.variantId, SHOP_B, PRICE_DROP)
      await delivered(s)
      const pendingRepeat = await at()

      const tokens = latestConfirmation(s, email, PRICE_CONFIRM_MAIL)
      expect((await confirm(s, tokens.confirm)).status).toBe(200)
      await reprice(s, p, 1700)
      await subscribed(s, email, p.variantId, SHOP_A, PRICE_DROP)
      await delivered(s)
      const activeRepeat = await at()

      expect((await unsubscribe(s, tokens.unsubscribe)).status).toBe(200)
      await reprice(s, p, 1350)
      await subscribed(s, email, p.variantId, SHOP_A, PRICE_DROP)
      await delivered(s)
      const row = await rowOf(s, email, p.variantId, PRICE_DROP)

      expect([pendingRepeat, activeRepeat], 'repeats on a pending and an active row').toEqual([
        first,
        first,
      ])
      const now = (await s.k.services.product.getById(p.productId)).variants[0]!.priceMinor
      expect(now, 'the price the resubscribe saw').toBe(1350)
      expect([row.status, baselineOf(row)], 'the resubscribe').toEqual(['pending', now])
    })

    it('AC-3: a back_in_stock and a price_drop subscribe for one address and variant are two rows, the back_in_stock one with no baseline, and confirming one leaves the other pending', async () => {
      const p = await seedProduct(s.k, 0)
      const email = freshEmail('ac3-both')

      await subscribed(s, email, p.variantId, SHOP_A, KIND)
      await subscribed(s, email, p.variantId, SHOP_A, PRICE_DROP)
      await delivered(s)
      const res = await confirm(s, latestConfirmation(s, email, PRICE_CONFIRM_MAIL).confirm)
      expect(res.status, res.text.slice(0, 300)).toBe(200)

      const rows = await rowsWhere(s, 'email = ? AND variant_id = ?', [norm(email), p.variantId])
      expect(
        rows
          .map((r) => [r.kind, r.status, baselineOf(r)])
          .sort((x, y) => String(x[0]).localeCompare(String(y[0]))),
      ).toEqual([
        [KIND, 'pending', null],
        [PRICE_DROP, 'active', 1500],
      ])
      expect(new Set(rows.map((r) => r.id)).size).toBe(rows.length)
    })

    it('AC-4: a price_drop subscribe sends one alert-confirm-price-drop and no alert-confirm, with the row’s links, whose subject and text name the price drop and never back in stock; a back_in_stock subscribe still sends alert-confirm', async () => {
      const p = await seedProduct(s.k, 4)
      const watcher = freshEmail('ac4-confirm')
      const waiter = freshEmail('ac4-restock')

      await subscribed(s, watcher, p.variantId, SHOP_B, PRICE_DROP)
      await subscribed(s, waiter, p.variantId, SHOP_A, KIND)
      await delivered(s)

      expect(mailsTo(s, watcher).map((m) => m.template)).toEqual([PRICE_CONFIRM_MAIL])
      expect(mailsTo(s, waiter).map((m) => m.template)).toEqual([CONFIRM_MAIL])

      const row = await rowOf(s, watcher, p.variantId, PRICE_DROP)
      const vars = mailsTo(s, watcher)[0]!.vars
      expect(link(vars['confirmUrl'], '/alerts/confirm')).toEqual({
        origin: SHOP_B,
        token: row.confirm_token,
      })
      expect(link(vars['unsubscribeUrl'], '/alerts/unsubscribe')).toEqual({
        origin: SHOP_B,
        token: row.unsubscribe_token,
      })
      expect(link(vars['productUrl'], `/product/${p.slug}`).origin).toBe(SHOP_B)
      expect(vars['productName']).toBe(p.name)

      const rendered = renderEmailTemplate(PRICE_CONFIRM_MAIL, vars)
      expect(rendered.subject).toContain(p.name)
      expect(rendered.subject).toMatch(/price/i)
      expect(rendered.text).toContain(p.name)
      expect(rendered.text).toMatch(/price\b[\s\S]*\bdrop/i)
      expect(rendered.text).toContain(String(vars['confirmUrl']))
      expect(rendered.text).toContain(String(vars['unsubscribeUrl']))
      expect(`${rendered.subject}\n${rendered.text}`).not.toMatch(/back in stock/i)
    })
  })

  describe(`alerts: price drops, by the baseline rule, row by row (${dialect})`, () => {
    let s: Store
    const twice = { on: true }

    beforeAll(async () => {
      s = await openStore(options, { currency: PRICE_CURRENCY, retry: true })
      // At-least-once: while `twice.on`, the bus hands every event to the subscribers twice.
      const bus = s.k.eventBus
      const publish = bus.publish.bind(bus)
      bus.publish = async function <T>(event: NymbalEvent<T>): Promise<void> {
        await publish(event)
        if (twice.on) await publish(event)
      }
    }, 60_000)

    afterAll(async () => {
      await s?.close()
    })

    it('AC-15: property: after the price goes baseline, a rise, then a drop below it, each row is mailed from its own baseline to the new price, whatever the rise', async () => {
      twice.on = true
      await fc.assert(
        fc.asyncProperty(
          fc.integer({ min: 200, max: 5_000 }),
          fc.integer({ min: 1, max: 1_000 }),
          fc.integer({ min: 1, max: 150 }),
          async (start, rise, drop) => {
            const p = await seedProduct(s.k, 4)
            await reprice(s, p, start)
            await delivered(s)
            const atStart = freshEmail('ac15-start')
            const afterRise = freshEmail('ac15-rise')

            await activatePriceDrop(s, atStart, p.variantId)
            await reprice(s, p, start + rise)
            await delivered(s)
            await activatePriceDrop(s, afterRise, p.variantId)
            await reprice(s, p, start - drop)
            await delivered(s)

            const quoted = (email: string) =>
              mailsTo(s, email, PRICE_ALERT_MAIL).map((m) => [
                m.vars['previousPriceFormatted'],
                m.vars['priceFormatted'],
              ])
            const to = money(start - drop, PRICE_CURRENCY)
            expect([quoted(atStart), quoted(afterRise)]).toEqual([
              [[money(start, PRICE_CURRENCY), to]],
              [[money(start + rise, PRICE_CURRENCY), to]],
            ])
          },
        ),
        { numRuns: options.propertyRuns },
      )
    }, 300_000)

    it('AC-8: property: with every event delivered twice, over random price rises, drops and equal saves, subscription states and confirmation intervals passing, the price alerts sent equal the model: an active row is mailed exactly when the new price is below the previous one and its baseline, which then moves to the new price, and it stays active; pending and unsubscribed rows get nothing; each alert names both prices in the store currency, links the product and the row’s unsubscribe link at its origin, never says back in stock or one-time, and has one alert.sent.v1; confirmations are one per new or reissued row and one per interval on a pending row', async () => {
      twice.on = true
      const arbOps = fc.array(
        fc.oneof(
          { arbitrary: arbPriceSubscribe, weight: 2 },
          { arbitrary: arbConfirm, weight: 2 },
          { arbitrary: arbUnsubscribe, weight: 1 },
          { arbitrary: arbLapse, weight: 1 },
          { arbitrary: arbPrice, weight: 4 },
        ),
        { minLength: 1, maxLength: 12 },
      ) as fc.Arbitrary<PriceOp[]>
      await fc.assert(
        fc.asyncProperty(arbOps, async (ops) => {
          const product = await seedProduct(s.k, 4)
          const m = new PriceMachine(s, product, 1500)
          for (const op of ops) {
            await m.apply(op)
            const label = JSON.stringify(op)

            const rows = await rowsWhere(s, 'variant_id = ? AND kind = ?', [
              product.variantId,
              PRICE_DROP,
            ])
            expect(
              Object.fromEntries(rows.map((r) => [r.email, [r.status, baselineOf(r)]])),
              `${label}: statuses and baselines`,
            ).toEqual(
              Object.fromEntries(
                m.people
                  .filter((p) => p.state !== 'none')
                  .map((p) => [p.email, [p.state, p.baseline]]),
              ),
            )
            expect(
              m.people.map((p) => mailsTo(s, p.email, PRICE_CONFIRM_MAIL).length),
              `${label}: confirmations`,
            ).toEqual(m.people.map((p) => p.confirmations))
            expect(
              m.people.flatMap((p) =>
                mailsTo(s, p.email)
                  .filter((mail) => ![PRICE_CONFIRM_MAIL, PRICE_ALERT_MAIL].includes(mail.template))
                  .map((mail) => mail.template),
              ),
              `${label}: other mail`,
            ).toEqual([])
            expect(
              m.people.map((p) =>
                mailsTo(s, p.email, PRICE_ALERT_MAIL).map((mail) => [
                  mail.vars['previousPriceFormatted'],
                  mail.vars['priceFormatted'],
                  link(mail.vars['productUrl'], `/product/${product.slug}`).origin,
                ]),
              ),
              `${label}: alerts`,
            ).toEqual(
              m.people.map((p) =>
                p.alerts.map((a) => [
                  money(a.previous, PRICE_CURRENCY),
                  money(a.price, PRICE_CURRENCY),
                  a.origin,
                ]),
              ),
            )

            const triggers = await priceEventIds(s, product.variantId)
            const sent = (await eventRows(s.raw, 'type = ?', ['alert.sent.v1'])).map(
              (e) =>
                e.envelope.payload as {
                  subscriptionId: string
                  kind: string
                  triggerEventId: string
                },
            )
            for (const p of m.people) {
              const row = rows.find((r) => r.email === p.email)
              const alerts = mailsTo(s, p.email, PRICE_ALERT_MAIL)
              for (const mail of alerts) {
                expect(link(mail.vars['unsubscribeUrl'], '/alerts/unsubscribe'), label).toEqual({
                  origin: link(mail.vars['productUrl'], `/product/${product.slug}`).origin,
                  token: row?.unsubscribe_token,
                })
                const rendered = renderEmailTemplate(PRICE_ALERT_MAIL, mail.vars)
                const copy = `${rendered.subject}\n${rendered.text}`
                for (const part of [
                  mail.vars['previousPriceFormatted'],
                  mail.vars['priceFormatted'],
                  mail.vars['productUrl'],
                  mail.vars['unsubscribeUrl'],
                ]) {
                  expect(copy, `${label}: the alert's copy`).toContain(String(part))
                }
                expect(copy, label).not.toMatch(/back in stock|one-time/i)
              }
              const own = sent.filter((e) => e.subscriptionId === row?.id)
              expect(own.length, `${label}: alert.sent.v1 for ${p.email}`).toBe(alerts.length)
              for (const e of own) {
                expect(e.kind).toBe(PRICE_DROP)
                expect(triggers, label).toContain(e.triggerEventId)
              }
            }
          }
        }),
        {
          numRuns: options.propertyRuns,
          examples: [
            [
              [
                { kind: 'subscribe', who: 2, origin: 0 },
                { kind: 'subscribe', who: 2, origin: 1 },
                { kind: 'lapse', who: 2 },
                { kind: 'subscribe', who: 2, origin: 0 },
                { kind: 'subscribe', who: 0, origin: 1 },
                { kind: 'confirm', who: 0 },
                { kind: 'price', move: 'down', step: 300 },
                { kind: 'price', move: 'up', step: 300 },
                { kind: 'price', move: 'down', step: 300 },
                { kind: 'price', move: 'down', step: 100 },
                { kind: 'subscribe', who: 1, origin: 0 },
                { kind: 'price', move: 'down', step: 100 },
                { kind: 'confirm', who: 1 },
                { kind: 'price', move: 'equal', step: 1 },
                { kind: 'unsubscribe', who: 0 },
                { kind: 'price', move: 'down', step: 100 },
                { kind: 'subscribe', who: 0, origin: 0 },
                { kind: 'confirm', who: 0 },
                { kind: 'price', move: 'down', step: 50 },
              ],
            ],
          ],
        },
      )
    }, 300_000)

    it('AC-4: the price event carries the store currency, and each alert formats both prices from minor units in it', async () => {
      twice.on = false
      const p = await seedProduct(s.k, 4)
      const email = freshEmail('ac4-currency')
      await activatePriceDrop(s, email, p.variantId)

      await reprice(s, p, 1234)
      await delivered(s)

      const [event] = (await eventRows(s.raw, 'type = ?', [PRICE_CHANGED])).filter(
        (e) => (e.envelope.payload as { variantId?: string }).variantId === p.variantId,
      )
      expect(event?.envelope.payload).toMatchObject({
        previousPriceMinor: 1500,
        priceMinor: 1234,
        currency: s.k.config.store.currency,
      })
      expect(
        mailsTo(s, email, PRICE_ALERT_MAIL).map((m) => [
          m.vars['previousPriceFormatted'],
          m.vars['priceFormatted'],
        ]),
      ).toEqual([[money(1500, s.k.config.store.currency), money(1234, s.k.config.store.currency)]])
    })

    it('AC-8: when the adapter refuses one address once, the first price drop mails the other two and moves their baselines, leaves the refused row active at its baseline and the price event undelivered with attempts 1; the retry mails the refused row once and the others nothing more, moves its baseline, delivers the event, and each row has one alert.sent.v1 for it', async () => {
      twice.on = false
      const p = await seedProduct(s.k, 4)
      const emails = ['ac8-pa', 'ac8-pbad', 'ac8-pc'].map(freshEmail)
      const bad = emails[1]!
      for (const email of emails) await activatePriceDrop(s, email, p.variantId)
      const rowIds = await Promise.all(
        emails.map(async (e) => (await rowOf(s, e, p.variantId, PRICE_DROP)).id),
      )
      const tried = (email: string) =>
        s.mail.attempts.filter((m) => m.to === norm(email) && m.template === PRICE_ALERT_MAIL)
          .length
      const alerted = () => emails.map((e) => mailsTo(s, e, PRICE_ALERT_MAIL).length)
      const state = () =>
        Promise.all(
          emails.map(async (e) => {
            const row = await rowOf(s, e, p.variantId, PRICE_DROP)
            return [row.status, baselineOf(row)]
          }),
        )
      s.mail.refuse.set(norm(bad), 1)
      const before = await lastSeq(s)

      await reprice(s, p, 1200)
      await settled(s)

      const event = await triggerOf(s, PRICE_CHANGED, p.variantId, before)
      expect(alerted(), 'alerts after the first delivery').toEqual([1, 0, 1])
      expect(await state()).toEqual([
        ['active', 1200],
        ['active', 1500],
        ['active', 1200],
      ])
      expect(await deliveryOf(s, event.id)).toEqual([1, false, false])

      await retried(s)

      expect(alerted(), 'alerts after the retry').toEqual([1, 1, 1])
      expect(tried(bad)).toBe(2)
      expect(await state()).toEqual([
        ['active', 1200],
        ['active', 1200],
        ['active', 1200],
      ])
      expect(await deliveryOf(s, event.id)).toEqual([1, true, false])
      expect(await sentPerRow(s, rowIds, event.id)).toEqual(alerted())
    })

    it(`AC-8: when the adapter refuses one address on every attempt, the other active rows are mailed once and their baselines move; the refused row is tried ${MAX_ATTEMPTS} times (maxAttempts) and stays active with its baseline unmoved, the price event is dead before the refusals end, and the next drop below its baseline mails it alone`, async () => {
      twice.on = false
      const p = await seedProduct(s.k, 4)
      const a = freshEmail('ac8-pd-a')
      const bad = freshEmail('ac8-pd-bad')
      const c = freshEmail('ac8-pd-c')
      for (const email of [a, bad, c]) await activatePriceDrop(s, email, p.variantId)
      s.mail.refuse.set(norm(bad), Number.POSITIVE_INFINITY)
      const before = await lastSeq(s)

      await reprice(s, p, 1200)
      await settled(s)
      const event = await triggerOf(s, PRICE_CHANGED, p.variantId, before)
      for (let attempt = 2; attempt <= MAX_ATTEMPTS + 2; attempt += 1) await retried(s)

      const tried = (email: string) =>
        s.mail.attempts.filter((m) => m.to === norm(email) && m.template === PRICE_ALERT_MAIL)
          .length
      const alerted = () => [a, bad, c].map((e) => mailsTo(s, e, PRICE_ALERT_MAIL).length)
      const state = () =>
        Promise.all(
          [a, bad, c].map(async (e) => {
            const row = await rowOf(s, e, p.variantId, PRICE_DROP)
            return [row.status, baselineOf(row)]
          }),
        )
      expect(alerted()).toEqual([1, 0, 1])
      expect(tried(bad), 'sends to the refused address').toBe(MAX_ATTEMPTS)
      expect(await state()).toEqual([
        ['active', 1200],
        ['active', 1500],
        ['active', 1200],
      ])
      expect(await deliveryOf(s, event.id)).toEqual([MAX_ATTEMPTS, false, true])

      // The refusals end; a rise, then a drop below the refused row's baseline but not the others'.
      s.mail.refuse.delete(norm(bad))
      await reprice(s, p, 1400)
      await settled(s)
      await reprice(s, p, 1300)
      await settled(s)

      expect(alerted()).toEqual([1, 1, 1])
      expect(await state()).toEqual([
        ['active', 1200],
        ['active', 1300],
        ['active', 1200],
      ])
    })
  })

  describe(`alerts: an unsubscribe while a fan-out runs (${dialect})`, () => {
    let s: Store
    const twice = { on: false }
    const START_PRICE = 1500
    const DROPPED = 1200

    /** Each kind, the mail it alerts with, the event that triggers it and the stock it is seeded at. */
    const KINDS = [
      { kind: KIND, alert: ALERT_MAIL, trigger: 'product.restocked.v1', stock: 0 },
      { kind: PRICE_DROP, alert: PRICE_ALERT_MAIL, trigger: PRICE_CHANGED, stock: 4 },
    ] as const
    type Kind = (typeof KINDS)[number]

    beforeAll(async () => {
      s = await openStore(options)
      // At-least-once: while `twice.on`, the bus hands every event to the subscribers twice.
      const bus = s.k.eventBus
      const publish = bus.publish.bind(bus)
      bus.publish = async function <T>(event: NymbalEvent<T>): Promise<void> {
        await publish(event)
        if (twice.on) await publish(event)
      }
    }, 60_000)

    afterAll(async () => {
      await s?.close()
    })

    async function activated(k: Kind, email: string, variantId: string): Promise<void> {
      if (k.kind === KIND) await activate(s, email, variantId)
      else await activatePriceDrop(s, email, variantId)
    }

    /** The variant back in stock, or its price lowered below every row's baseline. */
    async function fire(k: Kind, p: Seeded): Promise<void> {
      if (k.kind === KIND) await restock(s, p.variantId, 1)
      else await reprice(s, p, DROPPED)
    }

    /**
     * Posts the row's unsubscribe from inside an alert's send and returns once a second connection reads the row
     * `unsubscribed`. The answer itself is left pending: the commit asks the relay for a drain, which waits for the
     * delivery this send is part of.
     */
    async function leaveDuringSend(row: Row): Promise<{ answer: Promise<Answer> }> {
      const answer = unsubscribe(s, row.unsubscribe_token)
      await vi.waitFor(
        async () => {
          const [now] = await rowsWhere(s, 'id = ?', [row.id])
          expect(now?.status).toBe('unsubscribed')
        },
        { timeout: 10_000, interval: 10 },
      )
      return { answer }
    }

    for (const k of KINDS) {
      it(`AC-3: (${k.kind}) of two active rows on one variant, the one unsubscribed through its link while the other’s alert is being sent gets no alert, stays unsubscribed and has no alert.sent.v1; the other is mailed once and recorded; the trigger is delivered, not failed`, async () => {
        twice.on = false
        const p = await seedProduct(s.k, k.stock)
        const emails = [freshEmail('ac3-a'), freshEmail('ac3-b')]
        for (const email of emails) await activated(k, email, p.variantId)
        const rows = await Promise.all(emails.map((e) => rowOf(s, e, p.variantId, k.kind)))
        const left: Array<{ email: string; answer: Promise<Answer> }> = []
        s.mail.onAlert = async (to) => {
          if (left.length > 0) return
          const other = rows.find((r) => r.email !== to)!
          left.push({ email: other.email, ...(await leaveDuringSend(other)) })
        }
        const before = await lastSeq(s)
        try {
          await fire(k, p)
          await delivered(s)
        } finally {
          s.mail.onAlert = null
        }

        const trigger = await triggerOf(s, k.trigger, p.variantId, before)
        expect(left.length, 'unsubscribes made while an alert was being sent').toBe(1)
        const answer = await left[0]!.answer
        expect([answer.status, said(answer)]).toEqual([200, 'unsubscribed'])
        const gone = rows.find((r) => r.email === left[0]!.email)!
        const mailed = rows.find((r) => r.email !== gone.email)!
        expect(
          [mailed, gone].map((r) => mailsTo(s, r.email, k.alert).length),
          'alerts to [the row being mailed, the row unsubscribed meanwhile]',
        ).toEqual([1, 0])
        expect(await sentPerRow(s, [mailed.id, gone.id], trigger.id)).toEqual([1, 0])
        const after = await Promise.all(
          [mailed, gone].map((r) => rowOf(s, r.email, p.variantId, k.kind)),
        )
        expect(after.map((r) => [r.status, baselineOf(r)])).toEqual(
          k.kind === KIND
            ? [
                ['fired', null],
                ['unsubscribed', null],
              ]
            : [
                ['active', DROPPED],
                ['unsubscribed', START_PRICE],
              ],
        )
        expect((await deliveryOf(s, trigger.id)).slice(1), '[delivered, dead]').toEqual([
          true,
          false,
        ])
      })
    }

    type Point = 'never' | 'before' | { during: number }
    const arbPlan = fc.record({
      confirmed: fc.oneof(
        { arbitrary: fc.constant(true), weight: 3 },
        { arbitrary: fc.constant(false), weight: 1 },
      ),
      point: fc.oneof(
        fc.constant<Point>('never'),
        fc.constant<Point>('before'),
        fc.nat({ max: 3 }).map((i): Point => ({ during: i })),
      ),
    })
    type Mark = { send: number } | { gone: number; during: number | null }

    it('AC-4: property: with every event delivered twice, over random subscription states of both kinds and each row unsubscribed before the trigger, while another row’s alert is sent or while its own is, a trigger and row have one alert.sent.v1 exactly when the row was active when its send was recorded; a row unsubscribed before its turn gets no mail, one unsubscribed during its own send at most that one and keeps unsubscribed and its baseline; a redelivery mails nothing more', async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.constantFrom(...KINDS),
          fc.array(arbPlan, { minLength: 2, maxLength: 4 }),
          async (k, plans) => {
            twice.on = false
            const p = await seedProduct(s.k, k.stock)
            const emails = plans.map((_, i) => freshEmail(`ac4-${i}`))
            for (const [i, plan] of plans.entries()) {
              if (plan.confirmed) await activated(k, emails[i]!, p.variantId)
              else await subscribed(s, emails[i]!, p.variantId, SHOP_A, k.kind)
            }
            await delivered(s)
            const rows = await Promise.all(emails.map((e) => rowOf(s, e, p.variantId, k.kind)))

            const timeline: Mark[] = []
            const answers: Array<Promise<Answer>> = []
            const leave = async (j: number, during: number | null): Promise<void> => {
              if (during === null)
                answers.push(Promise.resolve(await unsubscribe(s, rows[j]!.unsubscribe_token)))
              else answers.push((await leaveDuringSend(rows[j]!)).answer)
              timeline.push({ gone: j, during })
            }
            for (const [i, plan] of plans.entries())
              if (plan.point === 'before') await leave(i, null)
            const during = new Map<number, number[]>()
            for (const [j, plan] of plans.entries()) {
              if (typeof plan.point !== 'object') continue
              const at = plan.point.during % plans.length
              during.set(at, [...(during.get(at) ?? []), j])
            }
            await delivered(s)

            s.mail.onAlert = async (to) => {
              const i = rows.findIndex((r) => r.email === to)
              timeline.push({ send: i })
              const due = during.get(i) ?? []
              during.delete(i)
              for (const j of due) await leave(j, i)
            }
            const before = await lastSeq(s)
            twice.on = true
            try {
              await fire(k, p)
              await delivered(s)
            } finally {
              s.mail.onAlert = null
              twice.on = false
            }

            const trigger = await triggerOf(s, k.trigger, p.variantId, before)
            const sent = await sentPerRow(
              s,
              rows.map((r) => r.id),
              trigger.id,
            )
            const after = await Promise.all(emails.map((e) => rowOf(s, e, p.variantId, k.kind)))
            for (const [i, plan] of plans.entries()) {
              const label = `${k.kind} row ${i} ${JSON.stringify(plan)}: ${JSON.stringify(timeline)}`
              const sends = timeline.flatMap((m, at) => ('send' in m && m.send === i ? [at] : []))
              const goneAt = timeline.findIndex((m) => 'gone' in m && m.gone === i)
              const goneMark =
                goneAt === -1 ? null : (timeline[goneAt] as { during: number | null })
              const ownSend = goneMark !== null && goneMark.during === i
              expect(
                sends.filter((at) => goneAt !== -1 && at > goneAt),
                `${label}: alerts begun after its unsubscribe`,
              ).toEqual([])
              expect(sends.length, `${label}: alerts`).toBeLessThanOrEqual(1)
              const recorded = sends.length === 1 && !ownSend ? 1 : 0
              expect(sent[i], `${label}: alert.sent.v1`).toBe(recorded)
              if (plan.confirmed && goneMark === null) expect(sends.length, label).toBe(1)
              const status =
                goneMark !== null
                  ? 'unsubscribed'
                  : !plan.confirmed
                    ? 'pending'
                    : k.kind === KIND
                      ? 'fired'
                      : 'active'
              const baseline = k.kind === KIND ? null : recorded === 1 ? DROPPED : START_PRICE
              expect([after[i]!.status, baselineOf(after[i]!)], label).toEqual([status, baseline])
            }
            const unsubscribed = (await Promise.all(answers)).map((a) => [a.status, said(a)])
            expect(unsubscribed).toEqual(unsubscribed.map(() => [200, 'unsubscribed']))
            expect((await deliveryOf(s, trigger.id)).slice(1), '[delivered, dead]').toEqual([
              true,
              false,
            ])
          },
        ),
        {
          numRuns: options.propertyRuns,
          examples: [
            [
              KINDS[0],
              [
                { confirmed: true, point: { during: 0 } },
                { confirmed: true, point: { during: 0 } },
                { confirmed: true, point: 'never' },
              ],
            ],
            [
              KINDS[1],
              [
                { confirmed: true, point: { during: 1 } },
                { confirmed: true, point: { during: 0 } },
                { confirmed: false, point: 'before' },
              ],
            ],
          ],
        },
      )
    }, 300_000)
  })

  describe(`alerts: a delivery that has fallen behind its variant (${dialect})`, () => {
    let stock: Store
    let priced: Store

    beforeAll(async () => {
      stock = await openStore(options, { retry: true })
      priced = await openStore(options, { currency: PRICE_CURRENCY, retry: true })
    }, 120_000)

    afterAll(async () => {
      await stock?.close()
      await priced?.close()
    })

    /** Puts a dead row back as a retry does: not dead, no attempts, no wait. */
    const putBack = (s: Store, id: string): Promise<void> =>
      write(s, 'UPDATE events SET dead_at = NULL, attempts = 0, retry_at = NULL WHERE id = ?', [id])

    async function untilDead(s: Store, id: string): Promise<void> {
      for (let attempt = 2; attempt <= MAX_ATTEMPTS + 2; attempt += 1) await retried(s)
      expect(await deliveryOf(s, id), 'the event is dead').toEqual([MAX_ATTEMPTS, false, true])
    }

    it('AC-19: a restock that died, then a sell-out and a new active subscriber: the retry mails no one, leaves the rows active with no alert.sent.v1 and delivers the event; a later real restock mails the row', async () => {
      const s = stock
      const p = await seedProduct(s.k, 0)
      const first = freshEmail('ac19-first')
      await activate(s, first, p.variantId)
      s.mail.refuse.set(norm(first), Number.POSITIVE_INFINITY)
      const before = await lastSeq(s)
      await restock(s, p.variantId, 1)
      await settled(s)
      const event = await triggerOf(s, 'product.restocked.v1', p.variantId, before)
      await untilDead(s, event.id)
      s.mail.refuse.delete(norm(first))

      await restock(s, p.variantId, -1)
      await settled(s)
      const late = freshEmail('ac19-late')
      await activate(s, late, p.variantId)
      const rowIds = await Promise.all(
        [first, late].map(async (e) => (await rowOf(s, e, p.variantId)).id),
      )
      const alerted = () => [first, late].map((e) => mailsTo(s, e, ALERT_MAIL).length)
      const statuses = () =>
        Promise.all([first, late].map(async (e) => (await rowOf(s, e, p.variantId)).status))

      await putBack(s, event.id)
      await settled(s)

      expect(alerted(), 'alerts mailed by the retry of a stale restock').toEqual([0, 0])
      expect(await statuses(), 'the rows after the retry').toEqual(['active', 'active'])
      expect(await sentPerRow(s, rowIds, event.id), 'alert.sent.v1 for the stale trigger').toEqual([
        0, 0,
      ])
      expect(await deliveryOf(s, event.id), 'the event after the retry').toEqual([0, true, false])

      await restock(s, p.variantId, 1)
      await settled(s)

      expect(alerted(), 'alerts after a real restock').toEqual([1, 1])
      expect(await statuses(), 'the rows after a real restock').toEqual(['fired', 'fired'])
    }, 120_000)

    it('AC-20: a drop from 100 to 80 that died, then the price back at 100: the retry mails no one, the baseline stays 100, no alert.sent.v1 and the event is delivered; a later real drop to 90 mails the row quoting 90', async () => {
      const s = priced
      const p = await seedProduct(s.k, 4)
      await reprice(s, p, 100)
      await settled(s)
      const email = freshEmail('ac20')
      await activatePriceDrop(s, email, p.variantId)
      const row = await rowOf(s, email, p.variantId, PRICE_DROP)
      expect(baselineOf(row), 'the baseline when the row was confirmed').toBe(100)

      s.mail.refuse.set(norm(email), Number.POSITIVE_INFINITY)
      const before = await lastSeq(s)
      await reprice(s, p, 80)
      await settled(s)
      const event = await triggerOf(s, PRICE_CHANGED, p.variantId, before)
      await untilDead(s, event.id)
      s.mail.refuse.delete(norm(email))

      await reprice(s, p, 100)
      await settled(s)
      const alerts = () => mailsTo(s, email, PRICE_ALERT_MAIL)
      expect(alerts().length, 'alerts before the retry').toBe(0)

      await putBack(s, event.id)
      await settled(s)

      expect(alerts().length, 'alerts mailed by the retry of a stale drop').toBe(0)
      expect(
        baselineOf(await rowOf(s, email, p.variantId, PRICE_DROP)),
        'the baseline after the retry',
      ).toBe(100)
      expect((await rowOf(s, email, p.variantId, PRICE_DROP)).status).toBe('active')
      expect(
        await sentPerRow(s, [row.id], event.id),
        'alert.sent.v1 for the stale trigger',
      ).toEqual([0])
      expect(await deliveryOf(s, event.id), 'the event after the retry').toEqual([0, true, false])

      await reprice(s, p, 90)
      await settled(s)

      expect(
        alerts().map((m) => m.vars['priceFormatted']),
        'a real drop quotes the price',
      ).toEqual([money(90, PRICE_CURRENCY)])
      expect(baselineOf(await rowOf(s, email, p.variantId, PRICE_DROP))).toBe(90)
    }, 120_000)

    /** A row confirmed at a baseline of 100, on a product of its own. */
    async function ownedAt100(tag: string) {
      const s = priced
      const p = await seedProduct(s.k, 4)
      await reprice(s, p, 100)
      await settled(s)
      const email = freshEmail(tag)
      await activatePriceDrop(s, email, p.variantId)
      const row = await rowOf(s, email, p.variantId, PRICE_DROP)
      expect(baselineOf(row), 'the baseline when the row was confirmed').toBe(100)
      return { s, p, email, row }
    }

    /** Saves a price and answers the one price event it appended. */
    async function repriced(s: Store, p: Seeded, priceMinor: number) {
      const before = await lastSeq(s)
      await reprice(s, p, priceMinor)
      await settled(s)
      return triggerOf(s, PRICE_CHANGED, p.variantId, before)
    }

    it('AC-22: a drop from 100 to 80 whose sends fail, then 90 saved: the first event, once delivered, mails one alert quoting 90 and sets the baseline to 90, and the 80 to 90 event mails nothing', async () => {
      const { s, p, email, row } = await ownedAt100('ac22-rebound')
      s.mail.refuse.set(norm(email), Number.POSITIVE_INFINITY)
      const drop = await repriced(s, p, 80)
      expect(await deliveryOf(s, drop.id), 'the drop after its failed send').toEqual([
        1,
        false,
        false,
      ])
      const rebound = await repriced(s, p, 90)
      const alerts = () => mailsTo(s, email, PRICE_ALERT_MAIL)
      expect(alerts().length, 'alerts while the sends fail').toBe(0)

      s.mail.refuse.delete(norm(email))
      await retried(s)
      await retried(s)

      expect(
        alerts().map((m) => m.vars['priceFormatted']),
        'the alerts once the drop is delivered',
      ).toEqual([money(90, PRICE_CURRENCY)])
      const after = await rowOf(s, email, p.variantId, PRICE_DROP)
      expect([baselineOf(after), after.status], 'the row after the alert').toEqual([90, 'active'])
      expect(await sentPerRow(s, [row.id], drop.id), 'alert.sent.v1 for the drop').toEqual([1])
      expect(await sentPerRow(s, [row.id], rebound.id), 'alert.sent.v1 for the rise').toEqual([0])
      expect((await deliveryOf(s, drop.id))[1], 'the drop is delivered').toBe(true)
      expect((await deliveryOf(s, rebound.id))[1], 'the rise is delivered').toBe(true)
    }, 120_000)

    it('AC-22: drops from 100 to 80 to 70 whose sends fail: once delivered they mail one alert quoting 70, the baseline is 70 and alert.sent.v1 is published once', async () => {
      const { s, p, email, row } = await ownedAt100('ac22-further')
      s.mail.refuse.set(norm(email), Number.POSITIVE_INFINITY)
      const first = await repriced(s, p, 80)
      const second = await repriced(s, p, 70)

      s.mail.refuse.delete(norm(email))
      await retried(s)
      await retried(s)

      expect(
        mailsTo(s, email, PRICE_ALERT_MAIL).map((m) => m.vars['priceFormatted']),
        'the alerts once both drops are delivered',
      ).toEqual([money(70, PRICE_CURRENCY)])
      const after = await rowOf(s, email, p.variantId, PRICE_DROP)
      expect([baselineOf(after), after.status], 'the row after the alert').toEqual([70, 'active'])
      const sent = [
        ...(await sentPerRow(s, [row.id], first.id)),
        ...(await sentPerRow(s, [row.id], second.id)),
      ]
      expect(
        sent.reduce((a, b) => a + b, 0),
        'alert.sent.v1 across both drops',
      ).toBe(1)
      expect((await deliveryOf(s, first.id))[1], 'the first drop is delivered').toBe(true)
      expect((await deliveryOf(s, second.id))[1], 'the second drop is delivered').toBe(true)
    }, 120_000)

    it('AC-22: drops delivered in order each mail their own price, from the price before it, and move the baseline', async () => {
      const { s, p, email } = await ownedAt100('ac22-in-order')

      await repriced(s, p, 80)
      expect(baselineOf(await rowOf(s, email, p.variantId, PRICE_DROP))).toBe(80)
      await repriced(s, p, 70)

      expect(
        mailsTo(s, email, PRICE_ALERT_MAIL).map((m) => [
          m.vars['previousPriceFormatted'],
          m.vars['priceFormatted'],
        ]),
        'each alert: from, to',
      ).toEqual([
        [money(100, PRICE_CURRENCY), money(80, PRICE_CURRENCY)],
        [money(80, PRICE_CURRENCY), money(70, PRICE_CURRENCY)],
      ])
      expect(baselineOf(await rowOf(s, email, p.variantId, PRICE_DROP))).toBe(70)
    }, 120_000)
  })

  describe(`alerts: a subscribe naming the origin its links go to (${dialect})`, () => {
    let s: Store

    beforeAll(async () => {
      s = await openStore(options)
    }, 60_000)

    afterAll(async () => {
      await s?.close()
    })

    const ALLOWED = SHOP_A
    const OTHER_ALLOWED = SHOP_B

    /** A subscribe from `origin` that names where the links go. */
    const subscribeFor = (
      email: string,
      variantId: string,
      origin: string | null,
      linkOrigin: string | undefined,
    ): Promise<Answer> =>
      post(
        s.base,
        SUBSCRIBE,
        { email, variantId, kind: KIND, ...(linkOrigin === undefined ? {} : { linkOrigin }) },
        { ...s.csrf, ...(origin === null ? {} : { origin }) },
      )

    /** The alert.requested.v1 events for a variant, however many subscribes it took. */
    const requestedFor = async (variantId: string): Promise<unknown[]> =>
      (await eventRows(s.raw, 'type = ?', ['alert.requested.v1'])).filter(
        (e) => (e.envelope.payload as { variantId?: string }).variantId === variantId,
      )

    it('AC-12: a subscribe from an allowed Origin with an allowed linkOrigin writes the row’s origin as linkOrigin, and the confirmation’s confirm, unsubscribe and product links begin with it', async () => {
      const p = await seedProduct(s.k, 0)
      const email = freshEmail('link-origin')

      const res = await subscribeFor(email, p.variantId, ALLOWED, OTHER_ALLOWED)
      expect(res.status, res.text.slice(0, 300)).toBe(202)
      await delivered(s)

      const row = await rowOf(s, email, p.variantId)
      expect(row.origin).toBe(OTHER_ALLOWED)
      expect(row.origin).not.toBe(ALLOWED)

      const mails = mailsTo(s, email, CONFIRM_MAIL)
      expect(mails.length).toBe(1)
      const vars = mails[0]!.vars
      expect(link(vars['confirmUrl'], '/alerts/confirm').origin).toBe(row.origin)
      expect(link(vars['unsubscribeUrl'], '/alerts/unsubscribe').origin).toBe(row.origin)
      const product = new URL(String(vars['productUrl']))
      expect(product.origin).toBe(row.origin)
      expect(product.pathname).toBe(`/product/${p.slug}`)
    })

    it('AC-13: a linkOrigin outside the allowlist, or an allowed linkOrigin from an Origin outside it, answers 400 alerts.origin_not_allowed with no row and no event; with no linkOrigin the row’s origin is the Origin', async () => {
      const refused = [
        { origin: ALLOWED, linkOrigin: 'http://evil.test' },
        { origin: ALLOWED, linkOrigin: 'https://shop-a.test' },
        { origin: ALLOWED, linkOrigin: 'http://shop-a.test:8080' },
        { origin: ALLOWED, linkOrigin: 'http://shop-a.test.evil.test' },
        { origin: ALLOWED, linkOrigin: 'null' },
        { origin: ALLOWED, linkOrigin: '*' },
        { origin: 'http://evil.test', linkOrigin: ALLOWED },
        { origin: null, linkOrigin: ALLOWED },
      ]
      for (const attempt of refused) {
        const p = await seedProduct(s.k, 0)
        const email = freshEmail('link-origin-refused')

        const answer = await subscribeFor(email, p.variantId, attempt.origin, attempt.linkOrigin)
        await delivered(s)

        const label = JSON.stringify(attempt)
        expect([answer.status, said(answer)], label).toEqual([400, 'alerts.origin_not_allowed'])
        expect(await rowsWhere(s, 'variant_id = ?', [p.variantId]), label).toEqual([])
        expect(await requestedFor(p.variantId), label).toEqual([])
        expect(mailsTo(s, email), label).toEqual([])
      }

      const p = await seedProduct(s.k, 0)
      const email = freshEmail('link-origin-absent')
      const res = await subscribeFor(email, p.variantId, OTHER_ALLOWED, undefined)
      expect(res.status, res.text.slice(0, 300)).toBe(202)
      const row = await rowOf(s, email, p.variantId)
      expect(row.origin).toBe(OTHER_ALLOWED)
    })
  })

  describe(`alerts: a site on http.cors.kitOrigins (${dialect})`, () => {
    const KIT_SITE = 'http://www.kit.test'

    it('AC-13: a subscribe from a kit origin is taken, with a linkOrigin on either list; a linkOrigin on neither answers 400 with no row', async () => {
      const kit = await openStore(options, { kitOrigins: [KIT_SITE] })
      const send = (email: string, variantId: string, linkOrigin: string): Promise<Answer> =>
        post(
          kit.base,
          SUBSCRIBE,
          { email, variantId, kind: KIND, linkOrigin },
          { ...kit.csrf, origin: KIT_SITE },
        )
      try {
        for (const linkOrigin of [SHOP_A, KIT_SITE]) {
          const p = await seedProduct(kit.k, 0)
          const email = freshEmail('kit-origin')
          const res = await send(email, p.variantId, linkOrigin)
          expect(res.status, res.text.slice(0, 300)).toBe(202)
          expect((await rowOf(kit, email, p.variantId)).origin).toBe(linkOrigin)
        }

        const p = await seedProduct(kit.k, 0)
        const refused = await send(
          freshEmail('kit-origin-refused'),
          p.variantId,
          'http://evil.test',
        )
        await delivered(kit)
        expect([refused.status, said(refused)]).toEqual([400, 'alerts.origin_not_allowed'])
        expect(await rowsWhere(kit, 'variant_id = ?', [p.variantId])).toEqual([])
      } finally {
        await kit.close()
      }
    }, 60_000)
  })

  describe(`alerts: stores that cannot take a subscription (${dialect})`, () => {
    it('AC-2: a store whose only allowed origin is * answers 400 alerts.origin_not_allowed, with no row and no mail', async () => {
      const star = await openStore(options, { origins: ['*'] })
      try {
        const p = await seedProduct(star.k, 0)
        const email = freshEmail('ac2-star')
        const answers = [
          await subscribe(star, email, p.variantId, SHOP_A),
          await subscribe(star, email, p.variantId, 'http://anywhere.test'),
        ]
        await delivered(star)
        expect(answers.map((a) => [a.status, said(a)])).toEqual(
          answers.map(() => [400, 'alerts.origin_not_allowed']),
        )
        expect(await rowsWhere(star, 'variant_id = ?', [p.variantId])).toEqual([])
        expect(mailsTo(star, email)).toEqual([])
      } finally {
        await star.close()
      }
    }, 60_000)

    it('AC-2: a native email store answers 409 alerts.unavailable, with no row and no alert event', async () => {
      const native = await openStore(options, { email: 'native' })
      try {
        const p = await seedProduct(native.k, 0)
        const res = await subscribe(native, freshEmail('ac2-native'), p.variantId, SHOP_A)
        await delivered(native)
        expect([res.status, said(res)]).toEqual([409, 'alerts.unavailable'])
        expect(await native.raw.count(TABLE)).toBe(0)
        expect(await native.raw.count('events', "type LIKE 'alert.%'")).toBe(0)
      } finally {
        await native.close()
      }
    }, 60_000)
  })

  describe(`alerts: a statement that fails (${dialect})`, () => {
    it('AC-3: with its table renamed, a subscribe and a confirm each answer a 500 that says nothing more, and the log names what failed (the statement on Postgres, the table on SQLite) with no address, token or other value of the row', async () => {
      const s = await openStore(options)
      try {
        const { variantId } = await seedProduct(s.k, 0)
        const email = freshEmail('fault')
        await subscribed(s, email, variantId)
        await delivered(s)
        const { confirm_token: token } = await rowOf(s, email, variantId)
        await writeRaw(s.k, `ALTER TABLE ${TABLE} RENAME TO ${TABLE}_away`)
        s.logs.length = 0

        const answers = [await subscribe(s, email, variantId), await confirm(s, token)]

        const internal = { error: { code: 'internal', message: 'Internal server error' } }
        expect(answers.map(({ status, body }) => [status, body])).toEqual([
          [500, internal],
          [500, internal],
        ])
        const log = s.logs.join('')
        const failed =
          dialect === 'postgres'
            ? [`Failed query: insert into \\"${TABLE}\\"`, `from \\"${TABLE}\\" where`]
            : [`no such table: ${TABLE}`]
        expect(failed.filter((text) => !log.includes(text))).toEqual([])
        expect(
          [email, token, variantId, SHOP_A, 'params: ', '"params"'].filter((v) => log.includes(v)),
        ).toEqual([])
      } finally {
        await s.close()
      }
    }, 60_000)
  })

  describe(`alerts: the migration (${dialect})`, () => {
    it('AC-2: the alerts migration applies on top of the schema before it with existing rows, keeps every row, and gives the table its columns, unique keys and fan-out index', async () => {
      const target = await options.fresh()
      const before = migrationsBeforeAlerts(dialect)
      const raw = openRaw(dialect, target)
      try {
        await migrate(dialect, target, before.root)
        await seedAt(dialect, target)
        const kept = await tableCounts(raw, dialect)
        expect(Object.keys(kept)).not.toContain(TABLE)

        await migrate(dialect, target, MIGRATIONS_ROOT)

        const after = await tableCounts(raw, dialect)
        expect(Object.fromEntries(Object.keys(kept).map((t) => [t, after[t]]))).toEqual(kept)
        expect(after[TABLE]).toBe(0)
        expect(await columnsOf(raw, dialect)).toEqual(
          expect.arrayContaining([
            'id',
            'email',
            'kind',
            'variant_id',
            'product_id',
            'status',
            'confirm_token',
            'unsubscribe_token',
            'origin',
            'baseline_price_minor',
            'created_at',
            'updated_at',
            'confirmed_at',
            'confirmation_sent_at',
          ]),
        )
        expect(sortedIndexes(await indexesOf(raw, dialect))).toEqual(
          expect.arrayContaining([
            'unique (email, variant_id, kind)',
            'unique (confirm_token)',
            'unique (unsubscribe_token)',
            '(variant_id, kind, status)',
          ]),
        )
      } finally {
        await raw.close()
        before.drop()
      }
    }, 60_000)

    it('AC-9: the confirmation migration applies on top of 0019 with existing alert rows, keeps every row of every table, and gives alert_subscriptions confirmation_sent_at, typed as confirmed_at is and null on every existing row', async () => {
      const target = await options.fresh()
      const through = migrationsThrough(dialect, '0019')
      const raw = openRaw(dialect, target)
      const OLD_COLUMNS =
        'id, email, kind, variant_id, product_id, status, confirm_token, unsubscribe_token, origin, baseline_price_minor, created_at, updated_at, confirmed_at'
      try {
        await migrate(dialect, target, through.root)
        await seedAt(dialect, target)
        const variants = await raw.rows<{ id: string; product_id: string }>(
          'SELECT id, product_id FROM variants ORDER BY id',
        )
        const at = new Date().toISOString()
        const seeded: Array<[string, string, number | null, string | null]> = [
          ['pending', KIND, null, null],
          ['active', PRICE_DROP, 900, at],
          ['unsubscribed', KIND, null, at],
        ]
        for (const [i, [status, kind, baseline, confirmedAt]] of seeded.entries()) {
          const v = variants[i % variants.length]!
          await writeUnserved(
            dialect,
            target,
            `INSERT INTO ${TABLE} (${OLD_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              randomUUID(),
              freshEmail(`ac9-${i}`),
              kind,
              v.id,
              v.product_id,
              status,
              unknownToken(),
              unknownToken(),
              SHOP_A,
              baseline,
              at,
              at,
              confirmedAt,
            ],
          )
        }
        const kept = await tableCounts(raw, dialect)
        const columnsBefore = await columnsOf(raw, dialect)
        const rowsBefore = await raw.rows(`SELECT ${OLD_COLUMNS} FROM ${TABLE} ORDER BY id`)
        expect(kept[TABLE], 'alert rows before the migration').toBe(seeded.length)

        await migrate(dialect, target, MIGRATIONS_ROOT)

        const after = await tableCounts(raw, dialect)
        expect(Object.fromEntries(Object.keys(kept).map((t) => [t, after[t]]))).toEqual(kept)
        expect(await columnsOf(raw, dialect)).toEqual(
          [...columnsBefore, 'confirmation_sent_at'].sort(),
        )
        expect(await raw.rows(`SELECT ${OLD_COLUMNS} FROM ${TABLE} ORDER BY id`)).toEqual(
          rowsBefore,
        )
        expect(
          (
            await raw.rows<{ sent: unknown }>(
              `SELECT confirmation_sent_at AS sent FROM ${TABLE} ORDER BY id`,
            )
          ).map((r) => r.sent),
        ).toEqual(rowsBefore.map(() => null))
        expect(await columnTypeOf(raw, dialect, 'confirmation_sent_at')).toBe(
          await columnTypeOf(raw, dialect, 'confirmed_at'),
        )
      } finally {
        await raw.close()
        through.drop()
      }
    }, 60_000)
  })
}
