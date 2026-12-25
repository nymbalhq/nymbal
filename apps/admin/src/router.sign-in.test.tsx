import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClientProvider } from '@tanstack/react-query'
import { RouterProvider } from 'react-router'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { fakeShellApi } from '@/tests/admin-shell'
import { polyfillRadix } from '@/tests/order-page'
import { JsdomRequest } from '@/tests/render'

// The admin's own router, at /admin in the browser's address bar, against a fake admin API with sign-in: an email signs
// in with a token of its own, and every admin call with a revoked token, and every refresh, is refused.

const AT = '2026-11-19T10:00:00.000Z'
const SLUG = '50%-off'
const PRODUCT_URL = `/admin/products/${encodeURIComponent(SLUG)}?from=mail&x=1%262`

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
const REFUSED = { error: { code: 'auth.unauthorized', message: 'Not signed in' } }

const product = (name: string) => ({
  id: 'prod-1',
  slug: SLUG,
  name,
  description: '',
  shortDescription: '',
  status: 'active',
  type: 'simple',
  seoTitle: '',
  seoDescription: '',
  media: [],
  metadata: {},
  createdAt: AT,
  updatedAt: AT,
  categoryIds: [],
  variants: [],
})

function fakeApi() {
  const shell = fakeShellApi({ products: [product('First name')] })
  const answer = globalThis.fetch
  const state = { shell, live: '', held: undefined as Promise<void> | undefined }
  vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
    const { pathname } = new URL(input, 'http://localhost/admin/')
    if (pathname === '/api/auth/refresh') return json(REFUSED, 401)
    if (pathname === '/api/auth/logout') return json({ data: { ok: true } })
    if (pathname === '/api/auth/login') {
      const { email } = JSON.parse(init.body as string) as { email: string }
      state.live = `token-of-${email}`
      return json({ data: { accessToken: state.live, customer: { roles: ['admin'] } } })
    }
    if (pathname.startsWith('/api/admin/')) {
      const sent = new Headers(init.headers).get('Authorization')
      if (sent !== `Bearer ${state.live}`) return json(REFUSED, 401)
      if (pathname.startsWith('/api/admin/products/')) await state.held
    }
    return answer(input, init)
  })
  return state
}

/** Loads the admin at `url`, as a browser does: every module anew, so nobody is signed in. */
async function load(url: string) {
  vi.resetModules()
  window.history.replaceState(null, '', url)
  const { router } = await import('@/router')
  const { queryClient } = await import('@/lib/query-client')
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  )
  return { queryClient }
}

const address = () => window.location.pathname + window.location.search
const refetch = (queryClient: { invalidateQueries: () => Promise<void> }) =>
  act(() => queryClient.invalidateQueries())

async function signIn(email: string) {
  const user = userEvent.setup()
  await user.type(await screen.findByTestId('admin-login-email'), email)
  await user.type(screen.getByTestId('admin-login-password'), 'a-password')
  await user.click(screen.getByTestId('admin-login-submit'))
  await waitFor(() => expect(screen.queryByTestId('admin-login-form')).toBeNull())
}

beforeAll(polyfillRadix)
beforeEach(() => vi.stubGlobal('Request', JsdomRequest))
afterEach(() => vi.unstubAllGlobals())

// Kills: a sign-in redirect that forgets the page, or one that carries /admin into the target.
it('a link to a product opened while signed out shows the sign-in, and signing in opens that product at that URL', async () => {
  fakeApi()
  await load(PRODUCT_URL)
  await screen.findByTestId('admin-login-form')
  expect(window.location.pathname).toBe('/admin/login')

  await signIn('first@shop.test')

  expect(await screen.findByDisplayValue('First name')).toBeInTheDocument()
  expect(address()).toBe(PRODUCT_URL)
})

// Kills: a login page that goes to its link's target unchecked.
it('a crafted sign-in link signs in to the dashboard, on this site', async () => {
  fakeApi()
  await load(`/admin/login?redirect=${encodeURIComponent('//evil.example/x')}`)
  const before = window.location.origin
  await signIn('first@shop.test')
  expect(window.location.origin + address().replace(/\/$/, '')).toBe(`${before}/admin`)
})

// Kills: a lost session that forgets the page; one that leaves the first person's cached product, conversation,
// notifications, events or open command palette for the next.
it('a session lost on a product returns the next sign-in to it, and another person sees none of what the first one had', async () => {
  const api = fakeApi()
  const { queryClient } = await load(PRODUCT_URL)
  await signIn('first@shop.test')
  await screen.findByDisplayValue('First name')
  const { useAssistant } = await import('@/hooks/useAssistant')
  const { useNotifications } = await import('@/hooks/useNotifications')
  const { useEventTicker } = await import('@/realtime/handlers')
  const { useCommandPalette } = await import('@/hooks/useCommandPalette')
  const kept = () => [
    useAssistant.getState().exchanges.length,
    useNotifications.getState().notifications.length,
    useNotifications.getState().unreadCount,
    useEventTicker.getState().events.length,
    Number(useCommandPalette.getState().isOpen),
  ]
  act(() => {
    useAssistant.getState().ask('What did Jane buy?', '/')
    useNotifications
      .getState()
      .pushNotification({ type: 'order', title: 'New Order', message: 'Jane' } as never)
    useEventTicker.getState().pushEvent('order.placed', 'Jane')
    useCommandPalette.getState().open()
  })
  expect(kept()).toEqual([1, 1, 1, 1, 1])

  api.live = 'revoked'
  await refetch(queryClient)
  await screen.findByTestId('admin-login-form')
  expect(window.location.pathname).toBe('/admin/login')

  api.shell.products = [product('Second name')]
  let release!: () => void
  api.held = new Promise((resolve) => (release = resolve))
  await signIn('second@shop.test')
  expect(address()).toBe(PRODUCT_URL)
  expect(screen.queryByDisplayValue('First name'), 'before the server answers').toBeNull()
  expect(kept()).toEqual([0, 0, 0, 0, 0])
  await act(async () => release())
  expect(await screen.findByDisplayValue('Second name')).toBeInTheDocument()
})

// Kills: a sign-out that keeps the page it was pressed on.
it('signing out keeps no page: the next sign-in opens the dashboard', async () => {
  fakeApi()
  await load(PRODUCT_URL)
  await signIn('first@shop.test')
  await screen.findByDisplayValue('First name')
  await userEvent.setup().click(screen.getByRole('button', { name: 'Sign out' }))
  await screen.findByTestId('admin-login-form')
  expect(address()).toBe('/admin/login')

  await signIn('first@shop.test')
  expect(address().replace(/\/$/, '')).toBe('/admin')
})
