import type { ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook } from '@testing-library/react'
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { forgetLastRun, readLastRun, useProposalBulk } from './useProposalBulk'

// Deciding many proposals from the browser, one request at a time, against a fake admin API (fetch stubbed) on a fake
// clock: each POST is recorded with its time, its key and its body, and answered as the case says. A limit, the store's
// own as JSON or the edge's as an HTML page, is waited out; a refusal is counted; a server that is gone ends the run.
// What the tab keeps of the run, for an Inbox that opens after the page was left, is read as each request goes out.

type Verb = 'approve' | 'reject'
/** How one id's request is answered once no limit holds it. */
type End =
  | 'applied'
  | 'failed'
  | 'gone'
  | 'text_changed'
  | 'decided'
  | 'refused'
  | 'server error'
  | 'bad gateway'
  | 'signed out'
  | 'forbidden'
  | 'no answer'
/** The answer's Retry-After: absent, in seconds, as a date so many seconds ahead (behind when negative), or rubbish. */
type RetryAfter =
  | { kind: 'none' }
  | { kind: 'seconds'; value: number }
  | { kind: 'date'; ahead: number }
  | { kind: 'rubbish' }
interface Limit {
  html: boolean
  retryAfter: RetryAfter
}
interface Plan {
  limits: Limit[]
  end: End
}

/** The answers that end the run: nothing says the next id would fare better. */
const STOPS: readonly End[] = [
  'server error',
  'bad gateway',
  'signed out',
  'forbidden',
  'no answer',
]
/** So many limits in a row for one id end the run. */
const LIMITS_IN_A_ROW = 5
const DEFAULT_WAIT = 10
/** A wait that asks for none, or names a time gone by, is this long. */
const LEAST_WAIT = 1
/** A longer wait ends the run instead of being waited out. */
const LONGEST_WAIT = 120

/** The header as the store sends it, at the time it answers. */
function headerOf(retryAfter: RetryAfter): string | null {
  switch (retryAfter.kind) {
    case 'none':
      return null
    case 'seconds':
      return String(retryAfter.value)
    case 'date':
      return new Date(Date.now() + retryAfter.ahead * 1000).toUTCString()
    case 'rubbish':
      return 'soon'
  }
}

/** How long the run should wait after a 429 with this header. */
function waitOf(retryAfter: RetryAfter): number {
  switch (retryAfter.kind) {
    case 'none':
    case 'rubbish':
      return DEFAULT_WAIT
    case 'seconds':
      return Math.max(LEAST_WAIT, retryAfter.value)
    case 'date':
      return Math.max(LEAST_WAIT, retryAfter.ahead)
  }
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers })
const refusal = (status: number, code: string, message: string) =>
  json({ error: { code, message } }, status)

const failedMessage = (id: string) => `The product of ${id} could not be saved`
/** The store's not-found answer, which names the record's id. */
const goneMessage = (id: string) => `product not found: prod-of-${id}`
const refusedMessage = (id: string) => `Proposal ${id} is not the import's`

function answerOf(end: End, verb: Verb, id: string): Response {
  switch (end) {
    case 'applied':
      return json({ data: { id, status: verb === 'approve' ? 'applied' : 'rejected' } })
    case 'failed':
      return json({
        data: {
          id,
          status: 'failed',
          outcome: { status: 422, code: 'validation_failed', message: failedMessage(id) },
        },
      })
    case 'gone':
      return json({
        data: {
          id,
          status: 'failed',
          outcome: { status: 404, code: 'not_found', message: goneMessage(id) },
        },
      })
    case 'text_changed':
      return refusal(409, 'proposal.text_changed', 'the text changed')
    case 'decided':
      return refusal(409, 'proposal.decided', `Proposal ${id} is already applied`)
    case 'refused':
      return refusal(400, 'validation.failed', refusedMessage(id))
    case 'server error':
      return refusal(500, 'internal', 'Internal server error')
    case 'bad gateway':
      return new Response('<html>Bad gateway</html>', { status: 502 })
    case 'signed out':
      return refusal(401, 'auth.unauthorized', 'Authentication required')
    case 'forbidden':
      return refusal(403, 'auth.forbidden', 'Role required: admin')
    case 'no answer':
      throw new TypeError('Failed to fetch')
  }
}

interface Post {
  id: string
  verb: string
  key: string | null
  body: unknown
  sentAt: number
  answeredAt: number
  /** What the tab kept of the run as this request went out. */
  kept: ReturnType<typeof readLastRun>
}

function fakeApi(plans: ReadonlyMap<string, Plan>) {
  const posts: Post[] = []
  let inFlight = 0
  let mostInFlight = 0
  vi.stubGlobal('fetch', async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input instanceof Request ? input.url : input), 'http://localhost/')
    if (url.pathname === '/api/csrf') return json({ data: { token: 'csrf-tok' } })
    const route = /^\/api\/admin\/proposals\/([^/]+)\/([^/]+)$/.exec(url.pathname)
    if (route === null || init.method !== 'POST') {
      return refusal(404, 'not_mocked', `${init.method ?? 'GET'} ${url.pathname}`)
    }
    const id = decodeURIComponent(route[1]!)
    const nth = posts.filter((p) => p.id === id).length
    const post: Post = {
      id,
      verb: route[2]!,
      key: new Headers(init.headers).get('idempotency-key'),
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
      sentAt: Date.now(),
      answeredAt: Infinity,
      kept: readLastRun(),
    }
    posts.push(post)
    inFlight += 1
    mostInFlight = Math.max(mostInFlight, inFlight)
    // Long enough for a parallel run's next request to overlap this one.
    await new Promise((resolve) => setTimeout(resolve, 20))
    inFlight -= 1
    post.answeredAt = Date.now()
    const plan = plans.get(id)!
    const limit = plan.limits[nth]
    if (limit === undefined) return answerOf(plan.end, post.verb as Verb, id)
    const header = headerOf(limit.retryAfter)
    const headers: Record<string, string> = header === null ? {} : { 'retry-after': header }
    return limit.html
      ? new Response('<!doctype html><title>Too many requests</title>', { status: 429, headers })
      : json({ error: { code: 'rate_limit.exceeded', message: 'Too many requests' } }, 429, headers)
  })
  return {
    posts,
    get mostInFlight() {
      return mostInFlight
    },
  }
}

type Outcome = Awaited<ReturnType<ReturnType<typeof useProposalBulk>['run']>>
type Progress = ReturnType<typeof useProposalBulk>['progress']

const ADMIN = 'admin-7'

/**
 * One run to its end by the admin signed in, the clock moved on until it settles, by half a second at a time so that
 * every wait is rendered; the progress of every render.
 */
async function runBulk(
  verb: Verb,
  ids: string[],
  reason?: string,
): Promise<{ outcome: Outcome; seen: Progress[] }> {
  const queryClient = new QueryClient()
  queryClient.setQueryData(['me'], { userId: ADMIN, roles: ['admin'] })
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  const seen: Progress[] = []
  const { result, unmount } = renderHook(
    () => {
      const bulk = useProposalBulk()
      seen.push(bulk.progress)
      return bulk
    },
    { wrapper },
  )
  let outcome: Outcome | undefined
  act(() => {
    void result.current.run(verb, ids, reason).then((settled: Outcome) => {
      outcome = settled
    })
  })
  for (let step = 0; outcome === undefined && step < 8000; step += 1) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500)
    })
  }
  unmount()
  queryClient.clear()
  if (outcome === undefined) throw new Error('the run never settled')
  return { outcome, seen }
}

/** What a run should do, worked out from the plans alone. */
function expected(ids: string[], plans: ReadonlyMap<string, Plan>, verb: Verb) {
  const sent: string[] = []
  const outcome = {
    done: [] as string[],
    changed: [] as string[],
    decided: [] as string[],
    failed: [] as Array<{ id: string; message: string; gone?: true }>,
    notSent: [] as string[],
  }
  for (const [i, id] of ids.entries()) {
    const { limits, end } = plans.get(id)!
    // Sent once, then again after each limit waited out: a fifth in a row, or one asking too long a wait, ends it.
    const tooLong = limits.findIndex((limit) => waitOf(limit.retryAfter) > LONGEST_WAIT)
    const ends = Math.min(
      tooLong === -1 ? Infinity : tooLong + 1,
      limits.length >= LIMITS_IN_A_ROW ? LIMITS_IN_A_ROW : Infinity,
    )
    const limited = ends !== Infinity
    for (let n = 0; n < (limited ? ends : limits.length + 1); n += 1) sent.push(id)
    if (limited || STOPS.includes(end)) {
      outcome.notSent = ids.slice(i)
      break
    }
    if (end === 'applied') outcome.done.push(id)
    else if (end === 'text_changed') outcome.changed.push(id)
    else if (end === 'decided') outcome.decided.push(id)
    else if (end === 'gone') outcome.failed.push({ id, message: goneMessage(id), gone: true })
    else {
      outcome.failed.push({
        id,
        message: end === 'failed' ? failedMessage(id) : refusedMessage(id),
      })
    }
  }
  return { sent, outcome, verb }
}

const retryAfterArb: fc.Arbitrary<RetryAfter> = fc.oneof(
  fc.constant<RetryAfter>({ kind: 'none' }),
  fc.constant<RetryAfter>({ kind: 'rubbish' }),
  {
    weight: 3,
    arbitrary: fc
      .oneof(
        fc.integer({ min: -5, max: 0 }),
        fc.integer({ min: 1, max: LONGEST_WAIT }),
        fc.constantFrom(LONGEST_WAIT + 1, 3600, 2_147_484),
      )
      .map((value): RetryAfter => ({ kind: 'seconds', value })),
  },
  {
    weight: 2,
    arbitrary: fc
      .oneof(fc.integer({ min: -3600, max: 0 }), fc.integer({ min: 1, max: LONGEST_WAIT + 30 }))
      .map((ahead): RetryAfter => ({ kind: 'date', ahead })),
  },
)
const limitArb: fc.Arbitrary<Limit> = fc.record({ html: fc.boolean(), retryAfter: retryAfterArb })
const endArb: fc.Arbitrary<End> = fc.oneof(
  { weight: 5, arbitrary: fc.constant<End>('applied') },
  {
    weight: 5,
    arbitrary: fc.constantFrom<End>('failed', 'gone', 'text_changed', 'decided', 'refused'),
  },
  { weight: 1, arbitrary: fc.constantFrom<End>(...STOPS) },
)
const planArb: fc.Arbitrary<Plan> = fc.record({
  limits: fc.oneof(
    { weight: 6, arbitrary: fc.constant<Limit[]>([]) },
    { weight: 3, arbitrary: fc.array(limitArb, { minLength: 1, maxLength: LIMITS_IN_A_ROW - 1 }) },
    {
      weight: 1,
      arbitrary: fc.array(limitArb, { minLength: LIMITS_IN_A_ROW, maxLength: LIMITS_IN_A_ROW + 1 }),
    },
  ),
  end: endArb,
})

/** What a rejection can be answered: it runs no command and reads no text. */
const forVerb = (verb: Verb, plan: Plan): Plan =>
  verb === 'reject' && (plan.end === 'failed' || plan.end === 'gone' || plan.end === 'text_changed')
    ? { ...plan, end: 'applied' }
    : plan

beforeEach(() => {
  sessionStorage.clear()
  vi.useFakeTimers()
  // On a whole second, so that a Retry-After date, which counts whole seconds, names the wait it was made from.
  vi.setSystemTime(Date.UTC(2026, 11, 1, 10, 0, 0))
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('AC-12: deciding many proposals, one request at a time', () => {
  it('AC-12: property: for any ids and any answers, one request at a time goes to the verb’s route (approve with unchanged, reject with the reason given), each id under one key of its own; an id is sent again only after a 429, once its Retry-After (seconds or a date, at least 1 s) or 10 s is over, and a wait of more than 120 s ends the run; a refusal is counted and the run goes on, a fifth 429 in a row, a 5xx, 401, 403 or no answer ends it; the results are every id once, a failure marked gone only when the store answers not_found; each wait is numbered from 1; and the tab keeps, from the start, the admin, the counts answered so far and the rest as not confirmed, read back once and then forgotten', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<Verb>('approve', 'reject'),
        fc.option(fc.constantFrom('not our tone', 'too long'), { nil: undefined }),
        fc.array(planArb, { maxLength: 7 }),
        async (verb, reason, drawn) => {
          const ids = drawn.map((_, i) => `row-${i}`)
          const plans = new Map(ids.map((id, i) => [id, forVerb(verb, drawn[i]!)]))
          const api = fakeApi(plans)
          const label = JSON.stringify({ verb, reason, plans: [...plans.values()] })

          sessionStorage.clear()
          const { outcome, seen } = await runBulk(verb, ids, verb === 'reject' ? reason : undefined)

          const { sent, outcome: counted } = expected(ids, plans, verb)
          expect(
            api.posts.map((p) => p.id),
            label,
          ).toEqual(sent)
          expect(outcome, label).toEqual(counted)
          expect(
            outcome.done.length +
              outcome.changed.length +
              outcome.decided.length +
              outcome.failed.length +
              outcome.notSent.length,
            label,
          ).toBe(ids.length)
          expect(api.mostInFlight, label).toBe(Math.min(1, ids.length))

          // Kept from the start, as each request goes out: the ids answered before it by their counts, the rest not
          // confirmed; at the end, the outcome's counts.
          const keptOf = (o: Outcome) => ({
            verb,
            userId: ADMIN,
            done: o.done.length,
            changed: o.changed.length,
            decided: o.decided.length,
            failed: o.failed.length,
            notSent: o.notSent.length,
          })
          const before = (n: number) => {
            const answered = (id: string) => ids.indexOf(id) < n
            return keptOf({
              done: counted.done.filter(answered),
              changed: counted.changed.filter(answered),
              decided: counted.decided.filter(answered),
              failed: counted.failed.filter(({ id }) => answered(id)),
              notSent: ids.slice(n),
            })
          }
          expect(
            api.posts.map((p) => p.kept),
            label,
          ).toEqual(api.posts.map((p) => before(ids.indexOf(p.id))))
          expect(readLastRun(), label).toEqual(keptOf(outcome))
          forgetLastRun()
          expect(readLastRun(), label).toBeNull()

          // Each wait is numbered from 1, so that a countdown keyed on it starts again.
          const waits = seen.flatMap((p) => (p?.waitSeconds == null ? [] : [p.waits]))
          expect(
            waits.filter((n, i) => n !== waits[i - 1]),
            label,
          ).toEqual(Array.from({ length: sent.length - new Set(sent).size }, (_, i) => i + 1))

          const asked = verb === 'approve' ? { unchanged: true } : { reason }
          expect(
            api.posts.map((p) => [p.verb, { ...(p.body as object | undefined) }]),
            label,
          ).toEqual(api.posts.map(() => [verb, JSON.parse(JSON.stringify(asked))]))
          const keyOf = new Map(api.posts.map((p) => [p.id, p.key]))
          expect(
            api.posts.filter((p) => p.key === null || p.key !== keyOf.get(p.id)),
            label,
          ).toEqual([])
          expect(new Set(keyOf.values()).size, label).toBe(keyOf.size)

          for (const [i, post] of api.posts.entries()) {
            const before = api.posts[i - 1]
            if (before?.id !== post.id) continue
            const nth = api.posts.slice(0, i).filter((p) => p.id === post.id).length
            const wait = waitOf(plans.get(post.id)!.limits[nth - 1]!.retryAfter)
            const waited = post.sentAt - before.answeredAt
            expect(waited, `${label}: ${post.id} was sent again`).toBeGreaterThanOrEqual(
              wait * 1000,
            )
            expect(waited, `${label}: ${post.id} was sent again`).toBeLessThanOrEqual(
              wait * 1000 + 1000,
            )
          }
        },
      ),
      {
        numRuns: 80,
        examples: [
          // The edge's page of HTML, which is no JSON, with and without a wait of its own.
          [
            'approve',
            undefined,
            [
              {
                limits: [{ html: true, retryAfter: { kind: 'seconds', value: 3 } }],
                end: 'applied',
              },
              { limits: [{ html: true, retryAfter: { kind: 'none' } }], end: 'text_changed' },
              { limits: [], end: 'failed' },
              { limits: [], end: 'applied' },
            ],
          ],
          // No wait asked, or a time gone by, still waits; a wait past what a timer holds ends the run, sending no more.
          [
            'approve',
            undefined,
            [
              {
                limits: [
                  { html: false, retryAfter: { kind: 'seconds', value: 0 } },
                  { html: true, retryAfter: { kind: 'seconds', value: -1 } },
                  { html: false, retryAfter: { kind: 'date', ahead: -60 } },
                  { html: true, retryAfter: { kind: 'date', ahead: 30 } },
                ],
                end: 'applied',
              },
              {
                limits: [{ html: false, retryAfter: { kind: 'seconds', value: 2_147_484 } }],
                end: 'applied',
              },
              { limits: [], end: 'applied' },
            ],
          ],
          [
            'reject',
            'not our tone',
            [
              { limits: [], end: 'applied' },
              { limits: [], end: 'decided' },
              { limits: [], end: 'bad gateway' },
              { limits: [], end: 'applied' },
            ],
          ],
        ],
      },
    )
  }, 120_000)
})
