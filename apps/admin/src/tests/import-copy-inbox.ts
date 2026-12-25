import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { vi } from 'vitest'
import type { ProposalView } from '@nymbalhq/types'

// A fake admin API holding import copy that waits for a decision, for tests of the Inbox: the lists are paged as the
// server pages them, an approval takes its row off the waiting list (or is refused, as the test says), and every read
// and every POST is recorded.

const AT = '2026-12-01T10:00:00.000Z'

export function copyRow(n: number): ProposalView {
  return {
    id: `copy-${n}`,
    tool: 'admin_products_update',
    title: 'admin.products.update',
    command: 'product.update',
    args: { id: `prod-${n}`, description: `Written ${n}.` },
    handles: [],
    idempotencyKey: `import.prod-${n}.hash`,
    status: 'pending',
    proposer: { userId: 'role:import', agent: { name: 'nymbal-import' } },
    correlationId: 'import:woocommerce:1',
    createdAt: AT,
  }
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

export interface InboxApi {
  /** The rows waiting, newest first; a test adds one as an import still running would. */
  waiting: ProposalView[]
  /** The ids POSTed for a decision, in order. */
  posts: string[]
  /** Every read of the proposals, their counts and the import copy: path and query. */
  reads: string[]
}

export interface InboxApiOptions {
  /** Refused as text_changed, and left waiting. */
  changed?: ReadonlySet<string>
  /** Refused as decided by someone else since, and gone from the list. */
  decided?: ReadonlySet<string>
  /** Refused 401: the session is over. */
  signedOut?: ReadonlySet<string>
  /** Settled failed when approved, each with the store's message. */
  failed?: ReadonlyMap<string, string>
  /** Runs once an approval has been applied and before it is answered, as the live events of it arrive. */
  onDecided?: (row: ProposalView) => void
  /** Holds the answer of a POST. */
  hold?: (nth: number) => Promise<void> | undefined
  /** Answers the nth POST 429 with this Retry-After, when one is given. */
  limited?: (nth: number) => string | undefined
  /** The signed-in admin's user id, read at each ask; `admin-1` when not given. */
  me?: () => string
}

export function fakeInboxApi(rows: ProposalView[], opts: InboxApiOptions = {}): InboxApi {
  const api: InboxApi = { waiting: [...rows], posts: [], reads: [] }
  vi.stubGlobal('fetch', async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input instanceof Request ? input.url : input), 'http://localhost/')
    const { pathname, searchParams } = url
    if (pathname === '/api/csrf') return json({ data: { token: 'csrf-tok' } })
    if (pathname === '/api/admin/insights') return json({ data: { items: [] } })
    if (pathname === '/api/admin/me') {
      return json({ data: { userId: opts.me?.() ?? 'admin-1', roles: ['admin'], currency: 'GBP' } })
    }
    const decision = /^\/api\/admin\/proposals\/([^/]+)\/(approve|reject)$/.exec(pathname)
    if (decision !== null && init.method === 'POST') {
      const id = decodeURIComponent(decision[1]!)
      api.posts.push(id)
      await opts.hold?.(api.posts.length)
      const retryAfter = opts.limited?.(api.posts.length)
      if (retryAfter !== undefined) {
        return new Response('<!doctype html><title>Too many requests</title>', {
          status: 429,
          headers: { 'retry-after': retryAfter },
        })
      }
      const row = api.waiting.find((r) => r.id === id)!
      if (opts.changed?.has(id) === true) {
        return json({ error: { code: 'proposal.text_changed', message: 'its text changed' } }, 409)
      }
      if (opts.signedOut?.has(id) === true) {
        return json({ error: { code: 'auth.unauthorized', message: 'Sign in again' } }, 401)
      }
      api.waiting = api.waiting.filter((r) => r.id !== id)
      if (opts.decided?.has(id) === true) {
        return json({ error: { code: 'proposal.decided', message: 'already applied' } }, 409)
      }
      opts.onDecided?.(row)
      const failure = decision[2] === 'approve' ? opts.failed?.get(id) : undefined
      if (failure !== undefined) {
        // A message of the store's not-found shape is its answer for a product deleted since; any other, a refusal.
        const outcome = /\bnot found\b/.test(failure)
          ? { status: 404, code: 'not_found', message: failure }
          : { status: 422, code: 'validation_failed', message: failure }
        return json({ data: { ...row, status: 'failed', outcome } })
      }
      return json({
        data: { ...row, status: decision[2] === 'approve' ? 'applied' : 'rejected' },
      })
    }
    if (!/^\/api\/admin\/(proposals|import-copy)(\/|$)/.test(pathname)) {
      return json({ error: { code: 'not_mocked', message: pathname } }, 404)
    }
    api.reads.push(`${pathname}${url.search}`)
    if (pathname === '/api/admin/proposals') {
      return json({
        data: {
          items: [],
          nextCursor: null,
          pending: api.waiting.length,
          ...(api.waiting.length > 0 && { importCopy: api.waiting.length }),
        },
      })
    }
    if (pathname === '/api/admin/import-copy') {
      const limit = Math.min(Number(searchParams.get('limit') ?? '50'), 200)
      const listed = searchParams.get('status') === 'decided' ? [] : api.waiting
      const after = searchParams.get('cursor')
      const from = after === null ? 0 : listed.findIndex((r) => r.id === after) + 1
      const items = listed.slice(from, from + limit)
      return json({
        data: {
          items,
          nextCursor: from + limit < listed.length ? items.at(-1)!.id : null,
          pending: api.waiting.length,
        },
      })
    }
    const one = api.waiting.find((r) => pathname === `/api/admin/proposals/${r.id}`)
    return one === undefined
      ? json({ error: { code: 'proposal.not_found', message: pathname } }, 404)
      : json({ data: one })
  })
  return api
}

/** Opens the Import copy tab, as a click does (Radix acts on the press). */
export async function openImportTab(): Promise<void> {
  const tab = await screen.findByTestId('admin-inbox-tab-import', undefined, { timeout: 5000 })
  fireEvent.mouseDown(tab, { button: 0 })
  fireEvent.click(tab)
}

/** Opens the dialog of Approve all and waits until it can be confirmed; answers what it says. */
export async function openApproveAll(): Promise<string> {
  const all = await screen.findByTestId('admin-inbox-bulk-approve', undefined, { timeout: 5000 })
  await waitFor(() => {
    if ((all as HTMLButtonElement).disabled) throw new Error('Approve all is still disabled')
  })
  fireEvent.click(all)
  const confirm = await screen.findByTestId('admin-inbox-bulk-confirm', undefined, {
    timeout: 5000,
  })
  await waitFor(
    () => {
      if ((confirm as HTMLButtonElement).disabled) throw new Error('Confirm is still disabled')
    },
    { timeout: 5000 },
  )
  return screen.getByRole('dialog').textContent ?? ''
}

export const confirmBulk = () => fireEvent.click(screen.getByTestId('admin-inbox-bulk-confirm'))

/** The result line, once the run has ended. */
export async function bulkResult(timeout = 30_000): Promise<string> {
  const result = await screen.findByTestId('admin-inbox-bulk-result', undefined, { timeout })
  return result.textContent ?? ''
}

/** Lets every answer and every refetch that is due arrive. */
export async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
}
