import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { NymbalConfig } from '@nymbalhq/config'
import { renderEmailTemplate, type AdapterSetting } from '@nymbalhq/types'
import type { CommandStore } from '../../src/db/command-store.js'
import { createLogger } from '../../src/logger.js'
import { createNotifier } from '../../src/notifications/notifier.js'
import { settingValues } from '../../src/settings/load.js'
import { addSecret } from '../../src/settings/secret-set.js'
import {
  fault,
  mailChannel,
  notificationRows,
  openBench,
  pushChannel,
  START,
  STORE_INFO,
  type Bench,
} from '../support/notifications.js'
import { clockAt } from '../support/replica.js'

// An alert's text can come from an error, and an error can quote a key. Whatever a caller raises, what is pushed,
// mailed and stored holds no secret the process knows. The set of secrets is the process's and only grows, so each
// generated one starts and ends with characters no other text here has.

const HOUR = 60 * 60_000
const MASK = '***'
const ADDRESS = 'cc@dd.co'

let bench: Bench
let store: CommandStore
beforeAll(async () => {
  bench = await openBench()
  store = bench.open()
}, 60_000)
afterAll(async () => {
  await bench?.close()
})

const formsOf = (secret: string): string[] => {
  const bytes = Buffer.from(secret, 'utf8')
  return [secret, bytes.toString('base64'), bytes.toString('base64url')]
}

const secretArb = fc
  .string({
    unit: fc.constantFrom(...'ABCxyz0189', ...'"\\\'@./+=_-&?{} '),
    minLength: 4,
    maxLength: 40,
  })
  .map((core) => `Z9${core}9Z`)

/** One text of an alert: filler, then the secret in one of its forms, or none, then filler, an address somewhere. */
interface Text {
  before: number
  form: 0 | 1 | 2 | null
  after: number
  address: 'first' | 'last' | null
}

const filler = (length: number) => 'bcd fgh '.repeat(Math.ceil(length / 8)).slice(0, length)

/** The text with `held` where the secret's form goes. */
function write(text: Text, held: readonly string[]): string {
  const secret = text.form === null ? '' : held[text.form]!
  return [
    text.address === 'first' ? `${ADDRESS} ` : '',
    filler(text.before),
    secret,
    filler(text.after),
    text.address === 'last' ? ` ${ADDRESS}` : '',
  ].join('')
}

/** A text of at most about `cut` and a half characters, the secret as often as not lying across the cut. */
const textArb = (cut: number): fc.Arbitrary<Text> =>
  fc.record({
    before: fc.oneof(fc.integer({ min: 0, max: 20 }), fc.integer({ min: cut - 60, max: cut + 5 })),
    form: fc.constantFrom(0, 1, 2, null),
    after: fc.oneof(fc.integer({ min: 0, max: 20 }), fc.constant(Math.ceil(cut / 2))),
    address: fc.constantFrom('first', 'last', null),
  })

interface Alert {
  title: Text
  summary: Text
  data: Text
  subject: Text
  resolveTitle: Text
  resolveSummary: Text
}
const alertArb: fc.Arbitrary<Alert> = fc.record({
  title: textArb(120),
  summary: textArb(1000),
  data: textArb(100),
  subject: textArb(100),
  resolveTitle: textArb(120),
  resolveSummary: textArb(1000),
})

let keys = 0

/** Raises and resolves the alert with `held` in the secret's place: everything pushed, mailed and stored of it. */
async function told(alert: Alert, held: readonly string[], stored: boolean) {
  const key = `secret${(keys += 1)}.`
  const push = pushChannel()
  const mail = mailChannel()
  const notifier = createNotifier({
    adapter: push.adapter,
    email: { adapter: mail.adapter, to: ['ops@shop.example'] },
    storeInfo: STORE_INFO,
    ...(stored && { store }),
    logger: createLogger({ pretty: false, level: 'silent' }),
    now: () => START,
  })
  await notifier.raise(
    fault(key, {
      title: write(alert.title, held),
      summary: write(alert.summary, held),
      data: { check: write(alert.data, held), status: 503 },
      subjects: [write(alert.subject, held)],
    }),
  )
  await notifier.resolve(key, {
    title: write(alert.resolveTitle, held),
    summary: write(alert.resolveSummary, held),
    source: 'heartbeat',
  })
  const said = (n: { state: string; title: string; summary: string; data: object }) => {
    const { subjects, ...data } = n.data as Record<string, unknown>
    return {
      state: n.state,
      title: n.title,
      summary: n.summary,
      data,
      subjects: subjects === undefined ? [] : (JSON.parse(String(subjects)) as string[]),
    }
  }
  return {
    pushed: push.received.map((d) => said(d.notification)),
    mailed: mail.sent.map(({ template, vars }) => ({
      title: vars['title'],
      summary: vars['summary'],
      subject: renderEmailTemplate(template, vars).subject,
    })),
    stored: stored ? (await notificationRows(bench.raw, key)).map(said) : [],
  }
}

/** Every string in `value`, at any depth. */
function strings(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  if (typeof value !== 'object' || value === null) return []
  return Object.values(value).flatMap(strings)
}

describe('AC-4: no alert carries a secret of the store', () => {
  // Kills: a text that is only cleaned of addresses; the cut made before the scrub, which leaves the head of a key; a
  // subject scrubbed only inside its JSON, where a quote or a backslash in the key is escaped and no longer matches.
  it('AC-4: property: for any secret, as itself, in base64 or base64url, anywhere in the title, summary, data and subject of a raise and the title and summary of its resolve, across a cut too, with a store and without: what is pushed, mailed and stored is what the same alert with *** there gives, with no form of the secret and no address in it, and a text with neither is as it was up to its cut', async () => {
    await fc.assert(
      fc.asyncProperty(secretArb, alertArb, fc.boolean(), async (secret, alert, stored) => {
        addSecret(secret)
        const forms = formsOf(secret)

        const got = await told(alert, forms, stored)

        const texts = strings(got)
        expect(forms.filter((form) => texts.some((text) => text.includes(form)))).toEqual([])
        expect(texts.filter((text) => text.includes(ADDRESS))).toEqual([])
        expect(got).toEqual(await told(alert, [MASK, MASK, MASK], stored))
        expect(got.pushed.length).toBe(stored ? 2 : 1)
        expect(got.mailed.length).toBe(got.pushed.length)
        expect(got.stored.length).toBe(stored ? got.pushed.length : 0)

        const raised = got.pushed[0]!
        const plain = [
          { text: alert.title, max: 120, said: raised.title },
          { text: alert.summary, max: 1000, said: raised.summary },
          { text: alert.data, max: Infinity, said: raised.data['check'] },
          { text: alert.subject, max: Infinity, said: raised.subjects[0] },
        ].filter(({ text }) => text.form === null && text.address === null)
        expect(plain.map(({ said }) => said)).toEqual(
          plain.map(({ text, max }) => {
            const whole = write(text, forms)
            return whole.length <= max ? whole : `${whole.slice(0, max - 1)}…`
          }),
        )
      }),
      { numRuns: 200 },
    )
  }, 120_000)
})

describe('AC-5: a subject that held a secret is told once', () => {
  // Kills: a subject scrubbed where it is stored and not where it is compared, which reads as new every six hours.
  it('AC-5: raised again seven hours later at the same severity, a key naming the one subject answers null and pushes nothing, whichever form of the secret it holds; another subject is told', async () => {
    const secret = 'Z9 sk "live"\\key 9Z'
    addSecret(secret)
    for (const [i, form] of formsOf(secret).entries()) {
      const push = pushChannel()
      const clock = clockAt(START)
      const notifier = bench.notifier({ push, clock }, store)
      const raise = (subject: string) =>
        notifier.raise(fault(`told-once-${i}`, { subjects: [subject] }))

      const first = await raise(`endpoint ${form}`)
      clock.advance(7 * HOUR)
      const again = await raise(`endpoint ${form}`)
      const other = await raise('endpoint of another')

      expect([first?.status, again, other?.status]).toEqual(['delivered', null, 'delivered'])
      expect(push.received.length).toBe(2)
    }
  })
})

describe('a key the deploy sets is a secret too', () => {
  // Kills: only a value saved in Settings joining the secret set, so a provider key in the environment or the config
  // is sent whole when an alert quotes it.
  it('property: a declared secret the environment or the config sets, and no saved row, is in no form in what an alert pushes, mails or stores; a declared field that is not secret is left as it is', async () => {
    const declared: AdapterSetting[] = [
      { path: 'appId', label: 'Application ID', secret: false, env: 'SEARCH_APP_ID' },
      { path: 'apiKey', label: 'API key', secret: true, env: 'SEARCH_API_KEY' },
    ]
    const logger = createLogger({ pretty: false, level: 'silent' })
    await fc.assert(
      fc.asyncProperty(
        secretArb,
        fc.stringMatching(/^QW[A-Z]{8}$/),
        fc.constantFrom('env', 'config'),
        alertArb,
        async (secret, appId, from, alert) => {
          const set = { appId, apiKey: secret }
          const config = {
            commerce: { search: { provider: 'algolia', config: from === 'config' ? set : {} } },
          } as unknown as NymbalConfig
          const env = from === 'env' ? { SEARCH_APP_ID: appId, SEARCH_API_KEY: secret } : {}
          settingValues(
            config,
            [{ slot: 'search', provider: 'algolia', declared }],
            [],
            env,
            logger,
          )
          const forms = formsOf(secret)

          const texts = strings(await told(alert, forms, false))
          const plainId = { before: 0, form: 0, after: 0, address: null } as const
          const quoted = strings(await told({ ...alert, data: plainId }, [appId], false))

          expect(forms.filter((form) => texts.some((text) => text.includes(form)))).toEqual([])
          expect(quoted.some((text) => text.includes(appId))).toBe(true)
        },
      ),
      { numRuns: 50 },
    )
  }, 60_000)
})
