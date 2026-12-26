import type { RequestContext } from '@nymbalhq/types'

/**
 * The fields among those a search looks at that this request's agent surface withholds. A search matches each of them
 * only whole, so part of one tells nothing; the admin's own requests carry no agent and narrow nothing.
 */
export function wholeMatchOnly<F extends string>(ctx: RequestContext, fields: readonly F[]): F[] {
  const withheld = ctx.agent?.withheld ?? []
  return fields.filter((f) => withheld.includes(f))
}
