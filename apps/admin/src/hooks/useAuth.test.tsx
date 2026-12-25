import type { ReactNode } from 'react'
import { act, renderHook } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { clearToken, getToken, setToken } from '@/lib/auth'
import { queryClient } from '@/lib/query-client'
import { useAuth } from './useAuth'

// Who signing in lets in, and what signing out leaves behind, against a fake API.

const wrapper = ({ children }: { children: ReactNode }) => <MemoryRouter>{children}</MemoryRouter>

/** The hook, with `answer` as what the API says to everything but the CSRF read; each body sent is recorded. */
function setup(answer: () => Response) {
  const bodies: unknown[] = []
  vi.stubGlobal('fetch', async (path: string, init: RequestInit = {}) => {
    if (path === '/api/csrf') return new Response(JSON.stringify({ data: { token: 't' } }))
    bodies.push(init.body === undefined ? undefined : JSON.parse(String(init.body)))
    return answer()
  })
  return { bodies, auth: renderHook(() => useAuth(), { wrapper }).result }
}

const signedIn = (roles: string[]) => ({ data: { accessToken: 'access-1', customer: { roles } } })

afterEach(() => {
  vi.unstubAllGlobals()
  clearToken()
  queryClient.clear()
})

describe('signing in', () => {
  // Kills: a storefront customer's right password opening the admin; a token kept from an answer that refused.
  it.each([
    [
      'a customer who is no admin',
      200,
      signedIn(['customer']),
      'Not authorized: admin role required',
    ],
    [
      'a wrong password',
      401,
      { error: { code: 'x', message: 'Wrong password' } },
      'Wrong password',
    ],
    ['a refusal that carries a session', 403, signedIn(['admin']), 'Login failed'],
    ['too many tries', 429, { error: { code: 'x', message: 'x' } }, 'Too many sign-in attempts'],
  ])('%s is told why and holds no token', async (_who, status, body, message) => {
    const { auth, bodies } = setup(() => new Response(JSON.stringify(body), { status }))

    await act(async () => {
      await expect(auth.current.login('a@b.c', 'pw')).rejects.toThrow(message)
    })

    expect(bodies).toEqual([{ email: 'a@b.c', password: 'pw' }])
    expect(getToken()).toBeNull()
  })
})

describe('signing out', () => {
  // Kills: a token or the last admin's customers and orders left in the tab for whoever signs in next, above all
  // when the server could not be told.
  it('forgets the token and everything read, even when the server cannot be reached', async () => {
    const { auth, bodies } = setup(() => {
      throw new TypeError('Failed to fetch')
    })
    setToken('access-1')
    queryClient.setQueryData(['customers', 'list'], [{ email: 'a@b.c' }])
    const before = queryClient.getQueryCache().getAll().length

    await act(() => auth.current.logout())

    expect(bodies).toHaveLength(1)
    expect(getToken()).toBeNull()
    expect(queryClient.getQueryCache().getAll()).toHaveLength(before - 1)
  })
})
