import { IDEMPOTENCY_KEY_HEADER } from '@nymbalhq/types'
import { getToken, refreshSession } from '@/lib/auth'

export class ApiError extends Error {
  constructor(
    public code: string,
    message: string,
    public status: number,
    public context?: Record<string, unknown>,
    /** The answer's Retry-After in seconds, when it had one. */
    public retryAfter?: number,
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

/** Why the server refused a write: each issue's own message when it names them, else the error's. */
export function refusalOf(err: unknown, fallback: string): string {
  if (!(err instanceof ApiError)) return fallback
  const issues = err.context?.['issues']
  const messages = Array.isArray(issues)
    ? issues.flatMap((issue: { message?: unknown }) =>
        typeof issue.message === 'string' ? [issue.message] : [],
      )
    : []
  return messages.length > 0 ? messages.join('; ') : err.message
}

type UrlQuery = Record<string, string | number | boolean | undefined | null>

const CSRF_HEADER = 'x-csrf-token'
const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

let csrfToken: Promise<string> | null = null

/** The token `GET /api/csrf` answers for the API's `nymbal.csrf` cookie, fetched once and cached. */
function csrf(): Promise<string> {
  csrfToken ??= fetch('/api/csrf')
    .then(async (response) => {
      const body = (await response.json()) as { data?: { token?: string } }
      if (!response.ok || !body.data?.token) {
        throw new ApiError(
          'csrf.unavailable',
          `GET /api/csrf answered ${response.status}`,
          response.status,
        )
      }
      return body.data.token
    })
    .catch((err: unknown) => {
      csrfToken = null
      throw err
    })
  return csrfToken
}

async function isCsrfRejection(response: Response): Promise<boolean> {
  if (response.status !== 403) return false
  const body = (await response
    .clone()
    .json()
    .catch(() => ({}))) as { error?: { code?: string } }
  return body.error?.code === 'csrf.invalid'
}

/**
 * `fetch` with the CSRF token on unsafe methods. A refusal of the token (the cookie changed) fetches a fresh one and
 * retries once; a second refusal is returned as it is.
 */
export async function fetchWithCsrf(url: string, init: RequestInit = {}): Promise<Response> {
  const method = (init.method ?? 'GET').toUpperCase()
  if (!UNSAFE_METHODS.has(method)) return fetch(url, init)
  const send = async (): Promise<Response> => {
    const headers = new Headers(init.headers)
    headers.set(CSRF_HEADER, await csrf())
    return fetch(url, { ...init, headers })
  }
  const response = await send()
  if (!(await isCsrfRejection(response))) return response
  csrfToken = null
  return send()
}

function buildUrl(path: string, query?: UrlQuery): string {
  if (!query) return path
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null && value !== '') {
      params.set(key, String(value))
    }
  }
  const qs = params.toString()
  return qs ? `${path}?${qs}` : path
}

/**
 * Whether a call answered 401 with `sentToken` may be retried: once, after the shared refresh, or at once when a
 * concurrent refresh already replaced the token it sent. A session lost since it was sent is not refreshed again.
 */
async function renewedAfter401(sentToken: string | null): Promise<boolean> {
  const current = getToken()
  if (current !== sentToken) return current !== null
  return refreshSession()
}

/** A fresh key for one user intent: an admin write sent with it applies once, however often it is re-sent. */
export function newIdempotencyKey(): string {
  return crypto.randomUUID()
}

/** One intent's key, for a write a double click can send twice: hold it while the intent lasts. */
export interface WriteOptions {
  idempotencyKey?: string
}

interface RequestOptions {
  query?: UrlQuery
  idempotencyKey?: string
  /** The body as text, unparsed: an export. */
  text?: boolean
  /** The whole `{ data, meta }` envelope, for a paged list. */
  envelope?: boolean
  retried?: boolean
}

async function request<T>(
  method: string,
  path: string,
  body: unknown,
  opts: RequestOptions = {},
): Promise<T> {
  const { query, retried = false } = opts
  const token = getToken()
  const headers: Record<string, string> = {}
  if (token) {
    headers['Authorization'] = `Bearer ${token}`
  }
  // The same key on every send of this request: the CSRF refetch's and the 401 refresh's re-sends included.
  if (opts.idempotencyKey !== undefined) headers[IDEMPOTENCY_KEY_HEADER] = opts.idempotencyKey

  const url = buildUrl(path, query)
  const init: RequestInit = { method, headers }
  if (body !== undefined) {
    // Only declare a JSON content type when a body is actually sent —
    // Fastify rejects empty bodies that claim application/json.
    headers['Content-Type'] = 'application/json'
    init.body = JSON.stringify(body)
  }
  const response = await fetchWithCsrf(url, init)

  if (response.status === 401) {
    // An /api/auth/* 401 is an answer about credentials, and a call sent with no token had no session to renew.
    if (
      !retried &&
      token !== null &&
      !path.startsWith('/api/auth/') &&
      (await renewedAfter401(token))
    ) {
      return request<T>(method, path, body, { ...opts, retried: true })
    }
    const errData = (await response.json().catch(() => ({}))) as Record<string, unknown>
    const errObj = (errData as { error?: { code?: string; message?: string } }).error
    throw new ApiError(errObj?.code ?? 'UNAUTHORIZED', errObj?.message ?? 'Unauthorized', 401)
  }

  if (opts.text && response.ok) return (await response.text()) as T

  if (!response.ok) {
    // A proxy or an edge in front of the API can refuse with a page of HTML: the status still says what happened.
    const errData = (await response.json().catch(() => ({}))) as {
      error?: { code?: string; message?: string; context?: Record<string, unknown> }
    }
    const errObj = errData.error
    throw new ApiError(
      errObj?.code ?? 'UNKNOWN_ERROR',
      // Shown as it is by every screen that shows an API error's message.
      errObj?.message ?? `The store did not answer properly (HTTP ${response.status}). Try again.`,
      response.status,
      errObj?.context,
      retryAfterOf(response),
    )
  }

  const data = (await response.json()) as Record<string, unknown>

  if (opts.envelope) return data as T

  // Unwrap { data: T } envelope
  if ('data' in data) {
    return data['data'] as T
  }

  return data as T
}

/** `Retry-After` in seconds, given as seconds or as an HTTP date. */
function retryAfterOf(response: Response): number | undefined {
  const header = response.headers.get('retry-after')
  if (header === null || header.trim() === '') return undefined
  const seconds = Number(header)
  if (Number.isFinite(seconds)) return Math.max(0, seconds)
  const at = Date.parse(header)
  return Number.isNaN(at) ? undefined : Math.max(0, Math.ceil((at - Date.now()) / 1000))
}

/** An admin write carries a key: the caller's intent key, else one for this call alone. */
function write(opts: WriteOptions | undefined, path: string): RequestOptions {
  const key =
    opts?.idempotencyKey ?? (path.startsWith('/api/admin/') ? newIdempotencyKey() : undefined)
  return key === undefined ? {} : { idempotencyKey: key }
}

export const api = {
  get<T>(path: string, query?: UrlQuery): Promise<T> {
    return request<T>('GET', path, undefined, query === undefined ? {} : { query })
  },
  /** A GET of one page of a list: its entries and the `meta` (a cursor) that names the next page. */
  getPage<T>(path: string, query?: UrlQuery): Promise<{ data: T; meta?: Record<string, unknown> }> {
    return request('GET', path, undefined, { envelope: true, ...(query && { query }) })
  },
  /** A GET whose answer is text, such as an NDJSON export. */
  getText(path: string, query?: UrlQuery): Promise<string> {
    return request<string>('GET', path, undefined, { text: true, ...(query && { query }) })
  },
  post<T>(path: string, body?: unknown, opts?: WriteOptions): Promise<T> {
    return request<T>('POST', path, body, write(opts, path))
  },
  patch<T>(path: string, body?: unknown, opts?: WriteOptions): Promise<T> {
    return request<T>('PATCH', path, body, write(opts, path))
  },
  put<T>(path: string, body?: unknown, opts?: WriteOptions): Promise<T> {
    return request<T>('PUT', path, body, write(opts, path))
  },
  delete<T>(path: string, opts?: WriteOptions): Promise<T> {
    return request<T>('DELETE', path, undefined, write(opts, path))
  },
}
