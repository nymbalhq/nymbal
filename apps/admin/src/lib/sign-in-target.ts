import { matchRoutes } from 'react-router'

/** Where the admin is served: the router's basename. */
export const ADMIN_BASE = '/admin'

// Matched as the router matches it (decoded, any case, trailing slashes), so no spelling of it comes back to the form.
const LOGIN = [{ path: '/login' }]

/**
 * The sign-in page's path, naming the page to come back to. It is kept in the URL because a loader's redirect can
 * carry nothing else, and a reload of the sign-in page keeps it.
 */
export function signInPath({ pathname, search }: { pathname: string; search: string }): string {
  const page = signedInTarget(pathname.slice(ADMIN_BASE.length) + search)
  return page === '/' ? '/login' : `/login?redirect=${encodeURIComponent(page)}`
}

/**
 * Where a sign-in goes on to: the decoded `redirect` as the URL parser reads it, if that is a page of this admin, else
 * the dashboard. Anybody can write the link, so a value that could name another site is refused: one that does not
 * start with a single slash, encoded or not, before or after its dot segments are resolved, or that holds a control
 * character, which the parser drops.
 */
export function signedInTarget(redirect: string | null): string {
  const oneSlash = /^\/(?!\/|\\|%2f|%5c)/i
  if (redirect === null || !oneSlash.test(redirect)) return '/'
  if ([...redirect].some((c) => c < ' ' || c === '\x7f')) return '/'
  const url = new URL(redirect, window.location.origin)
  if (!oneSlash.test(url.pathname) || matchRoutes(LOGIN, url.pathname) !== null) return '/'
  return url.pathname + url.search + url.hash
}
