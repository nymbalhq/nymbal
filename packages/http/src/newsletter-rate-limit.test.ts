import { afterEach, describe, expect, it } from 'vitest'
import { securitySchema } from '@nymbalhq/config'
import { FastifyHttpAdapter } from './fastify-adapter.js'

// The adapter's guard bounds newsletter subscribes per IP: each may mail a stranger. The handler here always accepts,
// so a refusal can only be the limiter's.

const logger = {
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
  child() {
    return this
  },
}

const PATH = '/api/newsletter/subscribe'
const HOUR_S = 60 * 60
let adapter: FastifyHttpAdapter | undefined

afterEach(async () => {
  await adapter?.stop()
})

describe('the newsletter subscribe rate limit in the adapter guard', () => {
  it('AC-3: with the built-in rules, ten subscribes in an hour from one IP reach the handler and the eleventh answers 429, to be retried within the hour', async () => {
    let reached = 0
    // CSRF off isolates the limiter; the route's own CSRF is proven over HTTP in the platform suite.
    const security = securitySchema.parse({ adapter: 'middleware', csrf: false, rateLimit: {} })
    adapter = new FastifyHttpAdapter({ logger, security })
    adapter.registerRoute('POST', PATH, async () => {
      reached += 1
      return { status: 202, body: { data: { status: 'pending' } } }
    })
    await adapter.start(0, '127.0.0.1')

    const answers: Response[] = []
    for (let i = 0; i < 11; i += 1) {
      answers.push(
        await fetch(`http://127.0.0.1:${adapter.boundPort}${PATH}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email: `reader-${i}@newsletter.test` }),
        }),
      )
    }

    expect(answers.map((a) => a.status)).toEqual([...Array.from({ length: 10 }, () => 202), 429])
    expect(reached).toBe(answers.length - 1)
    const retryAfter = Number(answers.at(-1)!.headers.get('retry-after'))
    // More than any window shorter than the hour would answer.
    expect(retryAfter).toBeGreaterThan(HOUR_S / 2)
    expect(retryAfter).toBeLessThanOrEqual(HOUR_S)
  })
})
