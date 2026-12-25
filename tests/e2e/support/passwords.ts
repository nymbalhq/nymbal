import { randomUUID } from 'node:crypto'
import { request as playwrightRequest, type Page, type Request } from '@playwright/test'
import { API_URL, csrf } from './csrf'
import { expect } from './fixtures'

// What the password journeys share: a shopper registered through the API, a sign-in through the API that answers only
// its status, and a count of the requests a page sends.

export const RESET_PATH = '/account/reset-password'
export const FORGOT_PATH = '/account/forgot-password'

export interface Shopper {
  email: string
  password: string
}

export function newShopper(label: string): Shopper {
  const tag = randomUUID().slice(0, 8)
  return { email: `${label}-${tag}@e2e.test`, password: `Correct-${tag}-Horse` }
}

/**
 * Registers `shopper` through the API, on a request context of its own, and signs that session out: registering signs
 * in, and the account's sessions are then only the browsers' that a journey signs in.
 */
export async function registerThroughApi(shopper: Shopper): Promise<void> {
  const context = await playwrightRequest.newContext()
  try {
    const res = await context.post(`${API_URL}/api/auth/register`, {
      headers: await csrf(context),
      data: {
        email: shopper.email,
        password: shopper.password,
        firstName: 'Ada',
        lastName: 'Reset',
      },
    })
    expect(res.ok(), `POST /api/auth/register: ${await res.text()}`).toBe(true)
    const out = await context.post(`${API_URL}/api/auth/logout`, { headers: await csrf(context) })
    expect(out.ok(), `POST /api/auth/logout: ${await out.text()}`).toBe(true)
  } finally {
    await context.dispose()
  }
}

/** The status of `POST /api/auth/login` with these credentials, on a request context of its own. */
export async function apiSignInStatus(email: string, password: string): Promise<number> {
  const context = await playwrightRequest.newContext()
  try {
    const res = await context.post(`${API_URL}/api/auth/login`, {
      headers: await csrf(context),
      data: { email, password },
    })
    return res.status()
  } finally {
    await context.dispose()
  }
}

/** Counts the requests the page sends with `method` to the API `path`, for as long as the listener is on. */
export function requestsTo(
  page: Page,
  method: string,
  path: string,
): { count: () => number; stop: () => void } {
  const seen: string[] = []
  const listener = (req: Request): void => {
    if (req.method() === method && new URL(req.url()).pathname === path) seen.push(req.url())
  }
  page.on('request', listener)
  return { count: () => seen.length, stop: () => page.off('request', listener) }
}
