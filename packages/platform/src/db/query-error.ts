import { errorText } from '@nymbalhq/types'

/**
 * Whether `err` is drizzle's failed-statement error, which carries the statement on `query` and every bound value on
 * `params`. Recognised by its shape, so one thrown through another copy of drizzle is caught too.
 */
export function isQueryError(err: unknown): err is Error & { query: unknown; params: unknown } {
  return err instanceof Error && 'params' in err && 'query' in err
}

/**
 * A failed statement's error with none of its bound values. drizzle's query error puts every parameter (a password
 * hash, an email) in its message and on `params`, and a logger prints both; what is kept is the statement, whose values
 * are placeholders, and the driver's own message. Any other error is returned as it is.
 */
export function withoutQueryParams(err: unknown): unknown {
  if (!isQueryError(err)) return err
  const reason = err.cause instanceof Error ? err.cause.message : 'no reason given'
  return new Error(`Failed query: ${String(err.query)}: ${reason}`)
}

/**
 * Why a statement failed, in the driver's words alone: neither the statement nor its bound values. Any other error is
 * its own text.
 */
export function failureReason(err: unknown): string {
  if (!isQueryError(err)) return errorText(err)
  return err.cause === undefined ? 'the database gave no reason' : errorText(err.cause)
}
