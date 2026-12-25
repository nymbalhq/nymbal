import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createKernel } from '../support/kernel.js'
import { eventRows } from '../support/outbox.js'
import {
  confirmations,
  delivered,
  freshEmail,
  joined,
  KIT_SITE,
  newsletterSuite,
  openStore,
  press,
  SHOP_A,
  subscribe,
  suppressed,
  TABLE,
  tokenOf,
  type OpenKernel,
  type Store,
} from '../support/suites/newsletter.js'

// The newsletter list on SQLite, whose every transaction is checked for its event, and what does not turn on the
// dialect: the subscribes that are refused, and where an address or a token may not appear.

const open = (opts: OpenKernel) => createKernel({ dialect: 'sqlite', ...opts })

newsletterSuite('sqlite', { open, propertyRuns: 20 })

describe('the newsletter: refusals, events and logs', () => {
  let s: Store

  beforeAll(async () => {
    s = await openStore(open)
  }, 60_000)

  afterAll(async () => {
    await s?.close()
  })

  it('AC-3: a subscribe from no storefront of the store’s, or with no CSRF token, is refused with no row and no mail', async () => {
    const email = freshEmail('ac3')
    const answers = [
      await subscribe(s, email, { ...s.csrf, origin: 'http://elsewhere.test' }),
      await subscribe(s, email, { ...s.csrf, origin: KIT_SITE }),
      await subscribe(s, email, s.csrf),
      await subscribe(s, email, { origin: SHOP_A }),
    ]
    await delivered(s)

    expect(answers.map((a) => [a.status, a.said])).toEqual([
      [400, 'newsletter.origin_not_allowed'],
      [400, 'newsletter.origin_not_allowed'],
      [400, 'newsletter.origin_not_allowed'],
      [403, 'csrf.invalid'],
    ])
    const kept = async () => [
      await s.raw.count(TABLE, 'email = ?', [email]),
      confirmations(s, email).length,
    ]
    const before = await kept()
    expect(before).toEqual([0, 0])

    // The same address, asked for properly, is kept and mailed.
    await joined(s, email)
    expect(await kept()).toEqual(before.map((n) => n + 1))
  })

  it('AC-3: a store that only logs its mail refuses a subscribe with 409, with no row and no event', async () => {
    const native = await openStore(open, 'native')
    try {
      const eventsBefore = await native.raw.count('events')
      const answer = await subscribe(native, freshEmail('ac3-native'))
      expect([answer.status, answer.said], answer.text).toEqual([409, 'newsletter.unavailable'])
      expect(await native.raw.count(TABLE)).toBe(0)
      expect(await native.raw.count('events')).toBe(eventsBefore)
    } finally {
      await native.close()
    }
  }, 60_000)

  it('AC-5: no newsletter event, and no log line of a subscribe, a confirm, an unsubscribe or a mail sent or skipped, holds an address or a token', async () => {
    const [reader, bounced] = [freshEmail('ac5'), freshEmail('ac5-bounced')]
    await suppressed(s, bounced)
    const linesBefore = s.logs.length

    const links = await joined(s, reader)
    await subscribe(s, bounced)
    await press(s, 'unsubscribe', tokenOf(links.unsubscribe))
    await press(s, 'confirm', tokenOf(links.confirm))
    await delivered(s)

    const events = await eventRows(s.raw, "type LIKE 'newsletter.%'")
    expect([...new Set(events.map((e) => e.type))].sort()).toEqual([
      'newsletter.confirmed.v1',
      'newsletter.requested.v1',
      'newsletter.unsubscribed.v1',
    ])
    expect(events.map((e) => Object.keys(e.envelope.payload as object))).toEqual(
      events.map(() => ['subscriptionId']),
    )
    expect(s.logs.length, 'the lines read').toBeGreaterThan(linesBefore)
    const secrets = [reader, bounced, tokenOf(links.confirm), tokenOf(links.unsubscribe)]
    const holding = [...events.map((e) => JSON.stringify(e.envelope)), ...s.logs].filter((line) =>
      secrets.some((secret) => line.toLowerCase().includes(secret.toLowerCase())),
    )
    expect(holding).toEqual([])
  })
})
