import { randomUUID } from 'node:crypto'
import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { NymbalConfig } from '@nymbalhq/config'
import { renderEmailTemplate, type EmailAdapter } from '@nymbalhq/types'
import { createLogger } from '../../../src/logger.js'
import { serveKernel } from '../http.js'
import type { Dialect, Kernel } from '../kernel.js'
import { adminClient, type AdminClient } from '../money.js'
import { eventRows } from '../outbox.js'
import { openRaw, writeRaw, type RawReader } from '../raw.js'
import { primedShopper } from '../security.js'
import { createTestMailAdapter, type TestMailAdapter } from '../test-mail.js'

// The newsletter list over HTTP, against a kernel built from `src/` whose email slot is a capturing adapter (`custom`,
// so the store delivers). An address is on the merchant's list from the press of its mail's confirm link to the press
// of its unsubscribe link. Mail is read as the shopper reads it, rendered; rows are read from a second connection.

export interface OpenKernel {
  configure: (config: NymbalConfig) => NymbalConfig
  appOptions: { adapters?: { email: EmailAdapter } }
  logger: Kernel['logger']
}

export interface NewsletterSuiteOptions {
  /** A kernel on a database of its own, migrated to the newest migration. */
  open(opts: OpenKernel): Promise<Kernel>
  propertyRuns: number
}

export const SHOP_A = 'http://shop-a.test'
export const SHOP_B = 'http://shop-b.test'
export const KIT_SITE = 'http://kit-site.test'
export const TABLE = 'newsletter_subscriptions'
const SUBSCRIBE = '/api/newsletter/subscribe'
const TEMPLATE = 'newsletter-confirm'
const MINUTE_MS = 60_000

export interface Store {
  k: Kernel
  raw: RawReader
  mail: TestMailAdapter
  /** Every line the store logs, at every level, as JSON. */
  logs: string[]
  base: string
  /** The CSRF pair a browser on the storefront holds. */
  csrf: Record<string, string>
  admin: AdminClient
  close(): Promise<void>
}

/** `native` is a store whose email only logs. */
export async function openStore(
  open: NewsletterSuiteOptions['open'],
  email: 'custom' | 'native' = 'custom',
): Promise<Store> {
  const mail = createTestMailAdapter()
  const logs: string[] = []
  const k = await open({
    configure: (config) =>
      ({
        ...config,
        commerce: {
          ...config.commerce,
          ...(email === 'custom' && { email: { provider: 'custom' } }),
        },
        http: {
          ...config.http,
          cors: { ...config.http.cors, allowedOrigins: [SHOP_A, SHOP_B], kitOrigins: [KIT_SITE] },
        },
        security: {
          ...config.security,
          // Every subscribe comes from 127.0.0.1; the built-in bound is proven in the http package.
          rateLimit: {
            ...config.security.rateLimit,
            [SUBSCRIBE]: { requests: 100_000, window: '1m', action: 'block' },
          },
        },
      }) as NymbalConfig,
    appOptions: email === 'custom' ? { adapters: { email: mail } } : {},
    logger: createLogger({
      pretty: false,
      level: 'trace',
      destination: { write: (line: string) => void logs.push(line) },
    }),
  })
  const served = await serveKernel(k)
  const token = (await primedShopper(served.baseUrl)).jar.get('nymbal.csrf')!
  const raw = openRaw(k.dialect, k.target)
  return {
    k,
    raw,
    mail,
    logs,
    base: served.baseUrl,
    csrf: { cookie: `nymbal.csrf=${token}`, 'x-csrf-token': token },
    admin: await adminClient(k, served.baseUrl),
    async close() {
      await raw.close()
      await served.stop()
    },
  }
}

// ─── HTTP ─────────────────────────────────────────────────────────────────────────────────────────────────────────

export interface Answer {
  status: number
  text: string
  /** Its data's status, or its error's code. */
  said: string | undefined
}

async function post(
  s: Store,
  path: string,
  body: unknown,
  headers: Record<string, string>,
): Promise<Answer> {
  const res = await fetch(new URL(path, s.base), {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
  const text = await res.text()
  const parsed = JSON.parse(text) as { data?: { status?: string }; error?: { code: string } }
  return { status: res.status, text, said: parsed.data?.status ?? parsed.error?.code }
}

/** A subscribe as a storefront's browser sends it, or with the headers given in place of its own. */
export const subscribe = (
  s: Store,
  email: string,
  headers: Record<string, string> = { ...s.csrf, origin: SHOP_A },
): Promise<Answer> => post(s, SUBSCRIBE, { email }, headers)

/** A link's press as the storefront's server sends it: no cookie and no CSRF pair, the token alone. */
export const press = (s: Store, link: 'confirm' | 'unsubscribe', token: string): Promise<Answer> =>
  post(s, `/api/newsletter/${link}`, { token }, {})

export interface Subscriber {
  email: string
  confirmedAt: string
}

/** The merchant's list, as the admin reads it. */
export async function listed(s: Store): Promise<Subscriber[]> {
  const res = await s.admin.call<{ subscribers: Subscriber[] }>('GET', '/api/admin/newsletter')
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return res.body.data!.subscribers
}

const listedEmails = async (s: Store): Promise<string[]> => (await listed(s)).map((r) => r.email)

// ─── Rows and mail ────────────────────────────────────────────────────────────────────────────────────────────────

export const freshEmail = (role: string): string => `${role}-${randomUUID()}@newsletter.test`

/** Waits until every event has been handed to the bus, so every mail that will go has gone. */
export async function delivered(s: Store): Promise<void> {
  await vi.waitFor(
    async () => {
      const open = (await eventRows(s.raw)).filter((r) => r.deliveredAt == null && r.deadAt == null)
      expect(open.map((r) => r.type)).toEqual([])
    },
    { timeout: 10_000, interval: 20 },
  )
}

export interface Links {
  confirm: URL
  unsubscribe: URL
}

export const tokenOf = (link: URL): string => link.searchParams.get('token') ?? ''

/** The links of each confirmation mailed to an address, oldest first, from the text the shopper reads. */
export function confirmations(s: Store, email: string): Links[] {
  return s.mail.sent
    .filter((m) => m.to === email && m.template === TEMPLATE)
    .map((m) => {
      const { text } = renderEmailTemplate(m.template, m.vars)
      const urls = [...text.matchAll(/https?:\/\/[^\s"'<>]+/g)].map(([url]) => new URL(url))
      const to = (path: string): URL => {
        const found = urls.filter((url) => url.pathname === path)
        expect(found.length, `links to ${path} in: ${text}`).toBe(1)
        return found[0]!
      }
      return { confirm: to('/newsletter/confirm'), unsubscribe: to('/newsletter/unsubscribe') }
    })
}

/** Subscribed, and the mail read. */
export async function subscribed(s: Store, email: string): Promise<Links> {
  const answer = await subscribe(s, email)
  expect(answer.status, `subscribe ${email}: ${answer.text}`).toBe(202)
  await delivered(s)
  const links = confirmations(s, email).at(-1)
  if (links === undefined) throw new Error(`no confirmation reached ${email}`)
  return links
}

/** Subscribed and confirmed. */
export async function joined(s: Store, email: string): Promise<Links> {
  const links = await subscribed(s, email)
  const answer = await press(s, 'confirm', tokenOf(links.confirm))
  expect(answer.status, `confirm ${email}: ${answer.text}`).toBe(200)
  return links
}

/** The time since an address's last confirmation becomes `minutes`. */
const confirmationAged = (s: Store, email: string, minutes: number): Promise<void> =>
  writeRaw(s.k, `UPDATE ${TABLE} SET confirmation_sent_at = ? WHERE email = ?`, [
    new Date(Date.now() - minutes * MINUTE_MS).toISOString(),
    email,
  ])

/** The address hard-bounced: no more mail goes to it. */
export const suppressed = (s: Store, email: string): Promise<boolean> =>
  s.k.store.transaction((tx) =>
    s.k.repos.emailSuppression.suppress(tx, {
      email,
      reason: 'hard_bounce',
      eventId: randomUUID(),
      at: new Date(),
    }),
  )

// ─── The model: who is on the list ────────────────────────────────────────────────────────────────────────────────

/** `link` picks among the mails the address has had, the old ones too, so a link is pressed again and pressed late. */
type Step =
  | { kind: 'subscribe'; who: number; shouted: boolean }
  | { kind: 'confirm' | 'unsubscribe'; who: number; link: number }
  | { kind: 'wait'; who: number }

const arbWho = fc.integer({ min: 0, max: 1 })
const arbStep: fc.Arbitrary<Step> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant('subscribe' as const),
      who: arbWho,
      shouted: fc.boolean(),
    }),
  },
  {
    weight: 5,
    arbitrary: fc.record({
      kind: fc.constantFrom('confirm' as const, 'confirm' as const, 'unsubscribe' as const),
      who: arbWho,
      link: fc.nat(5),
    }),
  },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('wait' as const), who: arbWho }) },
)

const ask = (who: number): Step => ({ kind: 'subscribe', who, shouted: false })
const use = (kind: 'confirm' | 'unsubscribe', who: number, link: number): Step => ({
  kind,
  who,
  link,
})
/** Each link pressed twice, then the first mail's confirm link again after leaving and after asking again. */
const LEAVES_AND_RETURNS: Step[] = [
  ask(0),
  use('confirm', 0, 0),
  use('confirm', 0, 0),
  use('unsubscribe', 0, 0),
  use('unsubscribe', 0, 0),
  use('confirm', 0, 0),
  ask(0),
  use('confirm', 0, 0),
  use('confirm', 0, 1),
]
/** A member who asks again once a confirmation would be due stays a member. */
const ASKS_AGAIN_LATER: Step[] = [
  ask(0),
  ask(1),
  use('confirm', 0, 0),
  { kind: 'wait', who: 0 },
  ask(0),
]

interface Person {
  email: string
  /** Each confirmation's links, with how many times the address had left when it was mailed. */
  mails: Array<{ links: Links; leaves: number }>
  leaves: number
  member: boolean
  /** The clock just before and just after the press that last put the address on the list. */
  joinedWithin: [number, number] | null
}

async function take(s: Store, people: Person[], step: Step): Promise<void> {
  const p = people[step.who]!
  const seen = JSON.stringify(step)
  if (step.kind === 'wait') return confirmationAged(s, p.email, 11)
  if (step.kind === 'subscribe') {
    const answer = await subscribe(s, step.shouted ? ` ${p.email.toUpperCase()} ` : p.email)
    expect([answer.status, answer.said], `${seen}: ${answer.text}`).toEqual([202, 'pending'])
    await delivered(s)
    for (const links of confirmations(s, p.email).slice(p.mails.length)) {
      p.mails.push({ links, leaves: p.leaves })
    }
    return
  }
  if (p.mails.length === 0) return
  const mail = p.mails[step.link % p.mails.length]!
  const before = Date.now()
  const answer = await press(s, step.kind, tokenOf(mail.links[step.kind]))
  const after = Date.now()
  if (step.kind === 'unsubscribe') {
    expect([answer.status, answer.said], seen).toEqual([200, 'unsubscribed'])
    p.leaves += 1
    p.member = false
    return
  }
  const current = mail.leaves === p.leaves
  expect([answer.status, answer.said], seen).toEqual(
    current ? [200, 'active'] : [404, 'newsletter.link_invalid'],
  )
  if (current && !p.member) p.joinedWithin = [before, after]
  if (current) p.member = true
}

// ─── The suite ────────────────────────────────────────────────────────────────────────────────────────────────────

export function newsletterSuite(dialect: Dialect, options: NewsletterSuiteOptions): void {
  describe(`the newsletter list (${dialect})`, () => {
    let s: Store

    beforeAll(async () => {
      s = await openStore(options.open)
    }, 60_000)

    afterAll(async () => {
      await s?.close()
    })

    it('AC-1: a subscribe stores one pending row and mails one confirmation, both its links at the storefront that asked', async () => {
      const email = freshEmail('ac1')

      const answer = await subscribe(s, ` ${email.toUpperCase()} `, { ...s.csrf, origin: SHOP_B })
      expect([answer.status, answer.said], answer.text).toEqual([202, 'pending'])
      await delivered(s)

      const rows = await s.raw.rows(`SELECT email, status FROM ${TABLE} WHERE lower(email) = ?`, [
        email,
      ])
      expect(rows).toEqual([{ email, status: 'pending' }])
      const mails = confirmations(s, email)
      expect(mails.map((m) => [m.confirm.origin, m.unsubscribe.origin])).toEqual([[SHOP_B, SHOP_B]])
      expect(tokenOf(mails[0]!.confirm)).not.toBe(tokenOf(mails[0]!.unsubscribe))
      expect(await listedEmails(s)).not.toContain(email)
    })

    it('AC-1: a new, a pending, an active, an unsubscribed and an account-holding address all get the same status and body', async () => {
      const pending = freshEmail('pending')
      await subscribed(s, pending)
      const active = freshEmail('active')
      await joined(s, active)
      const left = freshEmail('left')
      const out = await press(s, 'unsubscribe', tokenOf((await joined(s, left)).unsubscribe))
      expect(out.status, out.text).toBe(200)
      const account = freshEmail('account')
      await s.k.services.auth.register({ email: account, password: 'correct-horse-battery' })

      const first = await subscribe(s, freshEmail('new'))
      expect(first.status, first.text).toBe(202)
      for (const [state, email] of Object.entries({ pending, active, left, account })) {
        expect(await subscribe(s, email), state).toEqual(first)
      }
    })

    it('AC-2: property: over any order of subscribes, confirms and unsubscribes, links pressed again and pressed late among them, the admin list holds exactly the addresses whose latest confirm followed their latest unsubscribe, and a confirm link from before an unsubscribe answers 404', async () => {
      await fc.assert(
        fc.asyncProperty(fc.array(arbStep, { minLength: 1, maxLength: 14 }), async (steps) => {
          const tag = randomUUID()
          const people: Person[] = [0, 1].map((i) => ({
            email: `p${i}-${tag}@newsletter.test`,
            mails: [],
            leaves: 0,
            member: false,
            joinedWithin: null,
          }))
          for (const step of steps) {
            await take(s, people, step)
            const list = await listed(s)
            expect(
              list
                .map((r) => r.email)
                .filter((email) => email.includes(tag))
                .sort(),
              `after ${JSON.stringify(step)}`,
            ).toEqual(people.filter((p) => p.member).map((p) => p.email))
            const times = list.map((r) => Date.parse(r.confirmedAt))
            expect(times, 'newest first').toEqual([...times].sort((a, b) => b - a))
            for (const p of people.filter((p) => p.member)) {
              const [before, after] = p.joinedWithin!
              const at = Date.parse(list.find((r) => r.email === p.email)!.confirmedAt)
              expect(at, `${p.email} confirmed at the press that joined it`).toBeGreaterThanOrEqual(
                before,
              )
              expect(at, `${p.email} confirmed at the press that joined it`).toBeLessThanOrEqual(
                after,
              )
            }
          }
        }),
        {
          numRuns: options.propertyRuns,
          examples: [[LEAVES_AND_RETURNS], [ASKS_AGAIN_LATER]],
        },
      )
    }, 300_000)

    it('AC-4: a repeat within 10 minutes mails nothing more and the first link still confirms; a later repeat is mailed again; an active address is mailed nothing', async () => {
      const email = freshEmail('ac4')
      const first = await subscribed(s, email)
      const sent = [confirmations(s, email).length]
      const repeatedAfter = async (minutes: number | null) => {
        if (minutes !== null) await confirmationAged(s, email, minutes)
        const answer = await subscribe(s, email)
        expect(answer.status, answer.text).toBe(202)
        await delivered(s)
        sent.push(confirmations(s, email).length)
      }

      await repeatedAfter(null)
      await repeatedAfter(9)
      await repeatedAfter(11)
      await repeatedAfter(null)
      const confirmed = await press(s, 'confirm', tokenOf(first.confirm))
      expect([confirmed.status, confirmed.said], confirmed.text).toEqual([200, 'active'])
      await repeatedAfter(11)

      expect(sent, 'at first, at once, at 9 min, at 11 min, at once, once active').toEqual([
        1, 1, 1, 2, 2, 2,
      ])
      expect(await listedEmails(s)).toContain(email)
    })

    it('AC-4: a suppressed address is answered as any other, mailed nothing, and not in the list, one that was on it included', async () => {
      const [never, bounced, control] = ['never', 'bounced', 'control'].map(freshEmail) as [
        string,
        string,
        string,
      ]
      await joined(s, bounced)
      expect(await listedEmails(s)).toContain(bounced)
      await suppressed(s, never)
      await suppressed(s, bounced)

      const refusedNothing = await subscribe(s, never)
      await joined(s, control)

      expect(refusedNothing).toEqual(await subscribe(s, control))
      expect([never, control].map((email) => confirmations(s, email).length)).toEqual([0, 1])
      const list = await listedEmails(s)
      expect([never, bounced, control].filter((email) => list.includes(email))).toEqual([control])
    })
  })
}
