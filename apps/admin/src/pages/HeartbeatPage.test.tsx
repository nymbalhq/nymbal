import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import fc from 'fast-check'
import type { HeartbeatReport, HeartbeatRunRow, StoreNotificationRow } from '@nymbalhq/types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HeartbeatPage } from '@/pages/HeartbeatPage'
import { formatDate, formatRelative } from '@/lib/dates'
import { renderWithProviders } from '@/tests/render'

// The Heartbeat page against a fake admin API (fetch stubbed): `GET /api/admin/heartbeat` answers the report the test
// holds, and `POST /api/admin/notifications/test` what the test says, waiting while the test holds it. Everything the
// page shows is in the answer it got: the words for a status and a delivery are this file's own copy.

const HOUR_MS = 3_600_000
/** Whole hours before now, under ten of them: every one reads differently however the page writes a time. */
const hoursAgo = (n: number) => new Date(Date.now() - n * HOUR_MS).toISOString()

const STATUS_WORDS: Record<string, string> = {
  ok: 'OK',
  failed: 'Failed',
  unrecognised: 'Not recognised',
  card_refused: 'Card refused',
  key_refused: 'Key refused',
  provider_unreachable: 'Provider unreachable',
  refund_failed: 'Refund failed',
  // One this page does not know is shown as it is written.
  never_heard_of: 'never_heard_of',
}

type Run = Omit<HeartbeatRunRow, 'check' | 'status' | 'step'> & {
  check: string
  status: string
  step?: string
}

let made = 0
function run(over: Partial<Run> & Pick<Run, 'check' | 'status'>): Run {
  made += 1
  const n = String(made).padStart(12, '0')
  return {
    id: `0198f0aa-0000-7000-8000-${n}`,
    detail: `what run ${made} said`,
    startedAt: hoursAgo(1),
    durationMs: 1000 + made,
    ...over,
  }
}

interface Report {
  enabled: boolean
  checks: Array<{ check: string; last: Run; lastOkAt: string | null }>
  runs: Run[]
  notifications: StoreNotificationRow[]
  channels: HeartbeatReport['channels']
}

function report(over: Partial<Report> = {}): Report {
  return {
    enabled: true,
    checks: [],
    runs: [],
    notifications: [],
    channels: { provider: 'webhook', email: [] },
    ...over,
  }
}

function notification(over: Partial<StoreNotificationRow>): StoreNotificationRow {
  made += 1
  return {
    id: `0198f0bb-0000-7000-8000-${String(made).padStart(12, '0')}`,
    key: 'heartbeat.store',
    state: 'firing',
    severity: 'critical',
    title: `Alert ${made}`,
    summary: 'GET /health answered 503',
    occurredAt: hoursAgo(1),
    status: 'delivered',
    attempts: 1,
    lastError: null,
    channels: [{ channel: 'webhook', state: 'delivered' }],
    ...over,
  }
}

interface ChannelAnswer {
  channel: string
  delivered: boolean
  detail?: string
}
interface Refusal {
  status: number
  message: string
}
const isRefusal = (answer: object): answer is Refusal => 'message' in answer

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
const refused = ({ status, message }: Refusal) =>
  json({ error: { code: 'test.refused', message } }, status)

function fakeApi(answers: { report: Report | Refusal; test?: ChannelAnswer[] | Refusal }) {
  const api = {
    report: answers.report,
    reads: 0,
    /** The Idempotency-Key of each test notification asked for. */
    tests: [] as Array<string | null>,
    /** Set: each test notification waits for it. */
    held: undefined as Promise<void> | undefined,
  }
  vi.stubGlobal('fetch', async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(
      String(input instanceof Request ? input.url : input),
      'http://localhost/admin/',
    )
    const method = (init.method ?? 'GET').toUpperCase()
    if (url.pathname === '/api/csrf') return json({ data: { token: 'csrf-tok' } })
    if (method === 'GET' && url.pathname === '/api/admin/heartbeat') {
      api.reads += 1
      return isRefusal(api.report) ? refused(api.report) : json({ data: api.report })
    }
    if (method === 'POST' && url.pathname === '/api/admin/notifications/test') {
      api.tests.push(new Headers(init.headers).get('idempotency-key'))
      await api.held
      const answer = answers.test ?? []
      return isRefusal(answer) ? refused(answer) : json({ data: { channels: answer } })
    }
    return json({ error: { code: 'not_mocked', message: `${method} ${url.pathname}` } }, 404)
  })
  return api
}

const show = () => renderWithProviders(<HeartbeatPage />, { dataRouter: true })

const id = (...parts: string[]) => ['admin', 'heartbeat', ...parts].join('-')
const find = (...parts: string[]) => screen.findByTestId(id(...parts))
const gone = (...parts: string[]) => screen.queryByTestId(id(...parts)) === null
const textOf = (el: Element) => (el.textContent ?? '').replace(/\s+/g, ' ')

const ROW = /^admin-heartbeat-run-(?!.*-order$)/
const rowIds = () =>
  screen.queryAllByTestId(ROW).map((el) => el.dataset['testid']!.slice(id('run', '').length))

/** The status an element shows: the value and the words of the one `data-status` in it. */
function statusIn(el: HTMLElement): { status: string | undefined; words: string }[] {
  return [...el.querySelectorAll<HTMLElement>('[data-status]')].map((badge) => ({
    status: badge.dataset['status'],
    words: textOf(badge).trim(),
  }))
}

/** Whether `el` says `before` and then the time, in either form lib/dates.ts gives an instant. */
const saysTime = (el: Element, iso: string, before = '') =>
  [formatDate, formatRelative].some((format) => textOf(el).includes(`${before}${format(iso)}`))

/** 1234 ms, 1,234 ms or 1.2 s. */
const durationOf = (ms: number) =>
  new RegExp(
    `${String(Math.floor(ms / 1000))},?${String(ms % 1000).padStart(3, '0')} ?ms|${(ms / 1000).toFixed(1).replace('.', '\\.')}\\d* ?s`,
  )

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('AC-2: every check, and every run', () => {
  const everyStatus = Object.keys(STATUS_WORDS)

  // Kills: a failed check that reads as passing, a pass shown as the last run's time, a check or status the page was
  // not written for breaking it, and checks worked out from the runs listed instead of read.
  it('AC-2: one card per check of the answer, with the last run’s status and time, and when it last passed or that it never did', async () => {
    const checks = [
      {
        check: 'card',
        last: run({ check: 'card', status: 'ok', startedAt: hoursAgo(2) }),
        lastOkAt: hoursAgo(2),
      },
      {
        check: 'stock',
        last: run({ check: 'stock', status: 'never_heard_of', startedAt: hoursAgo(3) }),
        lastOkAt: null,
      },
      {
        check: 'store',
        last: run({ check: 'store', status: 'failed', startedAt: hoursAgo(4) }),
        lastOkAt: hoursAgo(7),
      },
    ]
    fakeApi({ report: report({ checks, runs: [checks[2]!.last] }) })
    show()
    await find('check', 'store')

    expect(
      screen.getAllByTestId(/^admin-heartbeat-check-/).map((el) => el.dataset['testid']),
    ).toEqual(checks.map((c) => id('check', c.check)))
    for (const [check, label] of [
      ['store', 'Store check'],
      ['card', 'Card check'],
      ['stock', 'stock'],
    ] as const) {
      const card = screen.getByTestId(id('check', check))
      const { last, lastOkAt } = checks.find((c) => c.check === check)!
      expect(textOf(card)).toContain(label)
      expect(statusIn(card), check).toEqual([
        { status: last.status, words: STATUS_WORDS[last.status] },
      ])
      expect(saysTime(card, last.startedAt), `${check}: ${textOf(card)}`).toBe(true)
      expect(textOf(card).includes('Never passed'), check).toBe(lastOkAt === null)
      expect(textOf(card).includes('Last passed'), check).toBe(lastOkAt !== null)
      expect(
        lastOkAt === null || saysTime(card, lastOkAt, 'Last passed '),
        `${check}: ${textOf(card)}`,
      ).toBe(true)
    }
  })

  // Kills: a run without its order, a link on a run that has none or to another run's order, a status shown in
  // another's words, rows sorted or dropped by the page.
  it('AC-2: one row per run in the answer’s order, each with its own check, status, step, detail, time, duration and payment, and a link to its order exactly when it has one', async () => {
    const runs = everyStatus.map((status, i) =>
      run({
        check: i % 2 === 0 ? 'store' : 'card',
        status,
        startedAt: hoursAgo(i + 1),
        durationMs: 1234 + i * 1111,
        ...(status === 'failed' && { step: 'checkout' }),
        ...(i % 2 === 0 ? { orderNumber: `NYM-10${i}` } : { paymentId: `pi_heartbeat_${i}` }),
      }),
    )
    fakeApi({ report: report({ runs }) })
    show()
    await find('run', runs[0]!.id)

    expect(rowIds()).toEqual(runs.map((r) => r.id))
    for (const r of runs) {
      const row = screen.getByTestId(id('run', r.id))
      const text = textOf(row)
      expect(statusIn(row)).toEqual([{ status: r.status, words: STATUS_WORDS[r.status] }])
      expect(text.toLowerCase()).toContain(r.check)
      for (const part of [r.detail, r.step ?? '', r.paymentId ?? '']) expect(text).toContain(part)
      expect(text).toMatch(durationOf(r.durationMs))
      expect(saysTime(row, r.startedAt), text).toBe(true)
    }
    const links = runs.map(
      (r) => screen.queryByTestId(id('run', r.id, 'order'))?.getAttribute('href') ?? null,
    )
    expect(links).toEqual(
      runs.map((r) => (r.orderNumber === undefined ? null : `/orders/${r.orderNumber}`)),
    )
  })

  it('AC-2: Refresh reads the report again and shows the run made since', async () => {
    const first = run({ check: 'store', status: 'failed', startedAt: hoursAgo(2) })
    const api = fakeApi({
      report: report({ runs: [first], checks: [{ check: 'store', last: first, lastOkAt: null }] }),
    })
    show()
    await find('run', first.id)
    const readsBefore = api.reads
    const since = run({ check: 'store', status: 'ok', startedAt: hoursAgo(1) })
    api.report = report({
      runs: [since, first],
      checks: [{ check: 'store', last: since, lastOkAt: since.startedAt }],
    })

    await userEvent.click(screen.getByTestId(id('refresh')))

    await waitFor(() => expect(rowIds()).toEqual([since.id, first.id]))
    expect(statusIn(screen.getByTestId(id('check', 'store')))).toEqual([
      { status: 'ok', words: 'OK' },
    ])
    expect(api.reads).toBe(readsBefore + 1)
  })
})

describe('AC-8: the payment webhooks check', () => {
  // Kills: the check and its failure shown as the keys the server writes, on its card or in its run's row.
  it('AC-8: a webhook_silent run’s card is labelled Payment webhooks and reads Paid, not applied, and so does its row', async () => {
    const last = run({ check: 'webhooks', status: 'webhook_silent' })
    fakeApi({
      report: report({ checks: [{ check: 'webhooks', last, lastOkAt: null }], runs: [last] }),
    })
    show()

    const card = await find('check', 'webhooks')
    const row = screen.getByTestId(id('run', last.id))
    for (const shown of [card, row]) {
      expect(textOf(shown)).toContain('Payment webhooks')
      expect(statusIn(shown)).toEqual([{ status: 'webhook_silent', words: 'Paid, not applied' }])
    }
  })
})

describe('AC-3: a heartbeat that is off, has not run, or cannot be read', () => {
  it('AC-3: off with nothing recorded, the page says how to turn it on, not that no run was recorded, and still sends a test', async () => {
    const api = fakeApi({
      report: report({ enabled: false }),
      test: [{ channel: 'webhook', delivered: true }],
    })
    show()

    const off = await find('off')
    expect(textOf(off)).toContain('features.heartbeat')
    expect(textOf(off)).toContain('heartbeat.store')
    expect(gone('empty')).toBe(true)
    await userEvent.click(screen.getByTestId(id('test')))
    expect(textOf(await find('test', 'result'))).toMatch(/delivered/i)
    expect(api.tests).toHaveLength(1)
  })

  // Kills: the notice in place of the page, so an alert still firing when the heartbeat was turned off is not seen.
  it('AC-3: off with runs and notifications recorded, the notice is above them and hides neither them nor the test button', async () => {
    const last = run({ check: 'store', status: 'failed' })
    const open = notification({ title: 'The store check failed' })
    fakeApi({
      report: report({
        enabled: false,
        runs: [last],
        checks: [{ check: 'store', last, lastOkAt: null }],
        notifications: [open],
      }),
    })
    show()

    const off = await find('off')
    const row = screen.getByTestId(id('run', last.id))
    expect(textOf(off)).toContain('features.heartbeat')
    expect(off.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    )
    expect(statusIn(screen.getByTestId(id('check', 'store')))).toEqual([
      { status: 'failed', words: 'Failed' },
    ])
    expect(textOf(screen.getByTestId(id('notifications')))).toContain(open.title)
    expect(screen.getByTestId(id('test'))).toBeEnabled()
  })

  it('AC-3: on with no run yet, the page says so and names the command that makes one, and does not say it is off', async () => {
    fakeApi({ report: report({ enabled: true }) })
    show()

    const empty = await find('empty')
    expect(textOf(empty)).toContain('No run recorded yet')
    expect(textOf(empty)).toContain('nymbal heartbeat')
    expect(gone('off')).toBe(true)
    expect(rowIds()).toEqual([])
  })

  it.each([
    [500, 'The store could not read its database'],
    [403, 'Your account may not read the heartbeat'],
  ])(
    'AC-3: a read refused %i shows the answer’s message, and no row, check or claim about the heartbeat',
    async (status, message) => {
      fakeApi({ report: { status, message } })
      show()

      expect(textOf(await find('error'))).toContain(message)
      expect(rowIds()).toEqual([])
      expect(screen.queryAllByTestId(/^admin-heartbeat-check-/)).toEqual([])
      expect([gone('off'), gone('empty'), gone('no-channel')]).toEqual([true, true, true])
    },
  )
})

describe('AC-4: what the store told its merchant, and whether it arrived', () => {
  const PHRASES = [
    'Delivered',
    'Written to the server log',
    'Pending, attempt',
    'Failed:',
    'Replaced by a later one',
  ]
  const NO_CHANNEL =
    'Alerts are only written to the server log. Set commerce.notifications to be told.'

  // Kills: a notification nobody was sent that reads as delivered; an attempt or an error of another row.
  it('AC-4: each notification is a row, in the answer’s order, with its key, state, severity, title, time and one delivery: delivered, only logged, pending at its attempt, failed with its error, or replaced', async () => {
    const native = [{ channel: 'native', state: 'delivered' as const }]
    const cases: Array<[StoreNotificationRow, string]> = [
      [
        notification({
          status: 'pending',
          attempts: 2,
          lastError: 'webhook: timeout',
          channels: [
            { channel: 'email:owner@shop.example', state: 'delivered' },
            { channel: 'webhook', state: 'pending' },
          ],
          occurredAt: hoursAgo(1),
        }),
        'Pending, attempt 2 of 6',
      ],
      [notification({ key: 'heartbeat.card', occurredAt: hoursAgo(2) }), 'Delivered'],
      [
        notification({
          state: 'resolved',
          severity: 'info',
          channels: native,
          occurredAt: hoursAgo(3),
        }),
        'Written to the server log',
      ],
      [
        notification({
          status: 'failed',
          severity: 'warning',
          attempts: 6,
          lastError: 'webhook: 503',
          channels: [{ channel: 'webhook', state: 'refused' }],
          occurredAt: hoursAgo(4),
        }),
        'Failed: webhook: 503',
      ],
      [
        notification({
          status: 'superseded',
          channels: [{ channel: 'webhook', state: 'pending' }],
          occurredAt: hoursAgo(5),
        }),
        'Replaced by a later one',
      ],
    ]
    fakeApi({ report: report({ notifications: cases.map(([row]) => row) }) })
    show()

    const table = within(await find('notifications'))
    const rows = table.getAllByRole('row').filter((el) => /Alert \d/.test(textOf(el)))
    expect(rows.map((el) => /Alert \d+/.exec(textOf(el))![0].trim()).length).toBe(cases.length)
    for (const [i, [row, delivery]] of cases.entries()) {
      const text = textOf(rows[i]!)
      for (const part of [row.title, row.key, delivery]) expect(text).toContain(part)
      for (const part of [row.state, row.severity]) expect(text.toLowerCase()).toContain(part)
      expect(saysTime(rows[i]!, row.occurredAt), text).toBe(true)
      expect(
        PHRASES.filter((phrase) => text.includes(phrase)),
        `the deliveries row ${i} claims`,
      ).toEqual(PHRASES.filter((phrase) => delivery.startsWith(phrase)))
    }
  })

  it('AC-4: the page says alerts only reach the server log exactly when the provider is native and no address is a channel', async () => {
    const said: Array<[string, number, string | null]> = []
    for (const provider of ['native', 'webhook']) {
      for (const email of [[], ['owner@shop.example']]) {
        fakeApi({ report: report({ channels: { provider, email } }) })
        const { unmount } = show()
        await find('empty')
        const warning = screen.queryByTestId(id('no-channel'))
        said.push([provider, email.length, warning === null ? null : textOf(warning).trim()])
        unmount()
        vi.unstubAllGlobals()
      }
    }

    expect(said).toEqual([
      ['native', 0, expect.stringContaining(NO_CHANNEL)],
      ['native', 1, null],
      ['webhook', 0, null],
      ['webhook', 1, null],
    ])
  })
})

/** What the result says of one channel: the text of the largest part of it that names that channel and no other. */
function lineOf(result: HTMLElement, name: string, others: string[]): string {
  const own = [result, ...result.querySelectorAll<HTMLElement>('*')].filter(
    (el) => textOf(el).includes(name) && !others.some((other) => textOf(el).includes(other)),
  )
  if (own.length === 0) throw new Error(`no line of its own for ${name} in: ${textOf(result)}`)
  return textOf(own[0]!)
}

/** Holds every test notification asked for from now on until the function it returns is called. */
function hold(api: ReturnType<typeof fakeApi>): () => void {
  let release: () => void = () => {}
  api.held = new Promise<void>((resolve) => {
    release = resolve
  })
  return () => {
    api.held = undefined
    release()
  }
}

describe('AC-6: the test notification', () => {
  const OWNER = 'owner@shop.example'
  const OPS = 'ops@shop.example'

  // Kills: a button that can be pressed again while its test is out, and a broken channel lost among those that work.
  it('AC-6: a click asks for one test and the button waits for the answer, which then says of each channel whether it was delivered and, if not, why', async () => {
    const api = fakeApi({
      report: report({ channels: { provider: 'webhook', email: [OWNER, OPS] } }),
      test: [
        { channel: 'webhook', delivered: false, detail: '503' },
        { channel: `email:${OWNER}`, delivered: true },
        { channel: `email:${OPS}`, delivered: false, detail: '451 try again later' },
      ],
    })
    const release = hold(api)
    show()
    const button = await find('test')
    expect(textOf(button)).toContain('Send a test notification')

    await userEvent.click(button)
    await waitFor(() => expect(api.tests).toHaveLength(1))
    expect(button).toBeDisabled()
    release()

    const result = await find('test', 'result')
    await waitFor(() => expect(textOf(result)).toContain(OPS))
    const push = lineOf(result, 'webhook', [OWNER, OPS])
    const owner = lineOf(result, OWNER, ['webhook', OPS])
    const ops = lineOf(result, OPS, ['webhook', OWNER])
    expect(
      [push, owner, ops].map((line) => /delivered/i.test(line) && !/not delivered/i.test(line)),
    ).toEqual([false, true, false])
    expect([push, owner, ops].map((line) => /failed/i.test(line))).toEqual([true, false, true])
    expect(push).toContain('503')
    expect(ops).toContain('451 try again later')
    await waitFor(() => expect(button).toBeEnabled())
    expect(api.tests).toHaveLength(1)
  })

  it('AC-6: a test the store only logged says so, and does not say it was delivered', async () => {
    fakeApi({
      report: report({ channels: { provider: 'native', email: [] } }),
      test: [{ channel: 'native', delivered: true }],
    })
    show()

    await userEvent.click(await find('test'))

    const said = textOf(await find('test', 'result'))
    expect(said).toContain('Written to the server log')
    expect(said).not.toMatch(/delivered/i)
  })

  it('AC-6: a refused test shows the refusal’s message where the result would be, and the button works again', async () => {
    const message = 'Your account may not send a test notification'
    const api = fakeApi({ report: report(), test: { status: 403, message } })
    show()
    const button = await find('test')

    await userEvent.click(button)

    await waitFor(() => expect(textOf(screen.getByTestId(id('test', 'result')))).toContain(message))
    expect(textOf(screen.getByTestId(id('test', 'result')))).not.toMatch(/delivered/i)
    await waitFor(() => expect(button).toBeEnabled())
    expect(api.tests).toHaveLength(1)
  })
})

describe('AC-7: one press, one test notification', () => {
  // Kills: a guard that waits for the re-render, so a double click sends two; and one key kept for the page's life,
  // which the store would answer from the first test without sending the second.
  it('AC-7: property: k clicks before the page can re-render ask for one test and show one result, and a press after the answer asks for another under a key of its own', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 5 }), async (k) => {
        const api = fakeApi({ report: report(), test: [{ channel: 'webhook', delivered: true }] })
        const release = hold(api)
        const { unmount } = show()
        try {
          const button = await find('test')
          act(() => {
            for (let i = 0; i < k; i += 1) button.click()
          })
          await waitFor(() => expect(api.tests.length).toBeGreaterThan(0))
          release()
          await find('test', 'result')
          await waitFor(() => expect(button).toBeEnabled())

          expect(api.tests).toHaveLength(1)
          expect(screen.getAllByTestId(id('test', 'result'))).toHaveLength(1)
          expect(textOf(screen.getByTestId(id('test', 'result'))).match(/webhook/g)).toHaveLength(1)

          await userEvent.click(button)
          await waitFor(() => expect(api.tests).toHaveLength(2))
          await waitFor(() => expect(button).toBeEnabled())
          expect(new Set(api.tests).size).toBe(2)
          expect(api.tests).not.toContain(null)
        } finally {
          release()
          unmount()
          vi.unstubAllGlobals()
        }
      }),
      { numRuns: 4, endOnFailure: true },
    )
  }, 30_000)
})
