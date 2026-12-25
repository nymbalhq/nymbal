import { afterEach, describe, expect, it, vi } from 'vitest'

// What a request carries and how it recovers, against a fake API. api.ts and auth.ts keep module state (the CSRF
// token, the session), so each case loads them afresh.

interface Sent {
  method: string
  path: string
  authorization: string | null
  contentType: string | null
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

/** Records every request; `answer` decides what each gets, the CSRF read and the role check included. */
async function load(answer: (sent: Sent, nth: number) => Response | Promise<Response>) {
  const sent: Sent[] = []
  vi.stubGlobal('fetch', async (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers)
    const request = {
      method: init.method ?? 'GET',
      path,
      authorization: headers.get('authorization'),
      contentType: headers.get('content-type'),
    }
    sent.push(request)
    return answer(request, sent.filter((s) => s.path === path).length)
  })
  vi.resetModules()
  const { api } = await import('./api')
  const auth = await import('./auth')
  return { api, ...auth, sent, to: (path: string) => sent.filter((s) => s.path === path) }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('a request', () => {
  // Kills: one failed read of the CSRF token kept as the answer, so no save works again until the page is reloaded.
  it('a save after a failed CSRF read asks for the token again and goes through', async () => {
    const { api, to } = await load(({ path }, nth) => {
      if (path !== '/api/csrf') return json({ data: { saved: true } })
      return nth === 1 ? json({ error: { code: 'down' } }, 503) : json({ data: { token: 't' } })
    })

    await expect(api.put('/api/admin/settings/a/b', { value: 'x' })).rejects.toMatchObject({
      code: 'csrf.unavailable',
      status: 503,
    })
    const savesBefore = to('/api/admin/settings/a/b').length
    expect(await api.put('/api/admin/settings/a/b', { value: 'x' })).toEqual({ saved: true })

    expect(to('/api/csrf')).toHaveLength(2)
    expect(to('/api/admin/settings/a/b')).toHaveLength(savesBefore + 1)
    expect(to('/api/admin/settings/a/b')[0]!.method).toBe('PUT')
  })

  // Kills: a second refresh for a 401 that arrives after another call already renewed the session: the refresh token
  // was rotated, and sending refreshes needlessly is how a chain gets revoked; a lost session refreshed again.
  it.each([
    ['renewed', 'fresh', ['Bearer old', 'Bearer fresh']],
    ['lost', null, ['Bearer old']],
  ])(
    'a 401 that lands once the session is already %s starts no refresh of its own',
    async (_state, now, attempts) => {
      const session = await load(({ path, authorization }) => {
        if (path === '/api/auth/refresh') return json({}, 401)
        if (authorization === 'Bearer fresh') return json({ data: 'read' })
        // While this call was away, another one's refresh settled.
        if (now === null) session.clearToken()
        else session.setToken(now)
        return json({ error: { code: 'auth.token_expired', message: 'expired' } }, 401)
      })
      session.setToken('old')

      const outcome = await session.api.get('/api/admin/orders').catch((e: Error) => e.message)

      expect(session.to('/api/admin/orders').map((s) => s.authorization)).toEqual(attempts)
      expect(outcome).toBe(now === null ? 'expired' : 'read')
      expect(session.sent).toHaveLength(attempts.length)
    },
  )

  // Kills: a save with nothing to send that still claims JSON, which the API refuses as an empty body: publish,
  // archive and mark delivered would all fail; an unset filter sent as the word "undefined", which matches nothing.
  it('only a request with a body claims JSON, and only a filter that is set is sent', async () => {
    const { api, to } = await load(() => json({ data: { token: 't' } }))

    await api.post('/api/admin/products/p-1/publish')
    await api.post('/api/admin/products', { name: 'Scarf' })
    await api.get('/api/admin/orders', { status: undefined, q: '', sort: null, limit: 0 })

    expect(to('/api/admin/products/p-1/publish')[0]!.contentType).toBeNull()
    expect(to('/api/admin/products')[0]!.contentType).toBe('application/json')
    expect(to('/api/admin/orders?limit=0')).toHaveLength(1)
  })
})
