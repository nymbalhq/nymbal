import { afterEach, describe, expect, it } from 'vitest'
import { nymbalConfigSchema, type NymbalConfig } from '@nymbalhq/config'
import { REMOTE_SECRET_ENV } from '../../src/services/legacy-remote.js'
import { createKernel } from '../support/kernel.js'
import {
  bodyOf,
  startOldPlatform,
  VALID_FALSE,
  validTrue,
  type FakeOldPlatform,
} from '../../src/tests/old-platform.js'
import { timersDuring } from '../../src/tests/timers.js'
import { login, me, openPasswordStore, type PasswordStore } from '../support/password-reset.js'
import {
  dateIn,
  OLD_PLATFORM_SECRET,
  refusalOf,
  REFUSED,
  tag,
} from '../support/suites/old-platform-sign-in.js'

// A booted store whose config names the old platform, over HTTP: a shopper the store has never seen signs in at the
// storefront's route with their old password, and a refusal that asked nobody takes as long as one that asked. The
// config is parsed with an HTTPS URL, as loadConfig parses a store's file, then pointed at the in-process fake.

const saved = process.env[REMOTE_SECRET_ENV]
const open: Array<{ close(): Promise<void> }> = []

afterEach(async () => {
  for (const x of open.splice(0).reverse()) await x.close()
  if (saved === undefined) delete process.env[REMOTE_SECRET_ENV]
  else process.env[REMOTE_SECRET_ENV] = saved
})

function pointedAt(config: NymbalConfig, url: string): NymbalConfig {
  const parsed = nymbalConfigSchema.parse({
    ...config,
    security: {
      ...config.security,
      auth: {
        ...config.security.auth,
        legacy: { until: dateIn(30), remote: { url: 'https://old.example/nymbal/check' } },
      },
    },
  }) as NymbalConfig
  const legacy = parsed.security.auth.legacy!
  return {
    ...parsed,
    security: {
      ...parsed.security,
      auth: { ...parsed.security.auth, legacy: { ...legacy, remote: { ...legacy.remote!, url } } },
    },
  }
}

async function storeWithOldPlatform(): Promise<{ s: PasswordStore; fake: FakeOldPlatform }> {
  process.env[REMOTE_SECRET_ENV] = OLD_PLATFORM_SECRET
  const fake = await startOldPlatform()
  open.push(fake)
  const s = await openPasswordStore((opts) =>
    createKernel({
      dialect: 'sqlite',
      ...opts,
      configure: (config) => pointedAt(opts.configure(config), fake.url),
    }),
  )
  open.push(s)
  return { s, fake }
}

/** Far over what a refusal costs without the wait, and over the 200 ms a store waits before it has a sample. */
const OLD_PLATFORM_MS = 800

describe('AC-14: a first sign-in over HTTP', () => {
  it('AC-14: an unknown shopper signs in at POST /api/auth/login with the password the old platform accepts and gets 200, the customer, an access token and the refresh cookie; /api/customers/me answers their email and the old platform’s first name; with the old platform down the same request answers 401 in the envelope a wrong password gets', async () => {
    const { s, fake } = await storeWithOldPlatform()
    const email = `first-${tag()}@old.test`
    fake.reply = () => validTrue({ firstName: 'Grace' })
    const signedIn = await login(s, email, 'old-platform-password')
    const profile = await me(s, signedIn.body.data?.accessToken ?? 'none')
    const profileBody = JSON.parse(profile.text || '{}') as {
      data?: { email?: string; firstName?: string }
    }

    const native = await s.k.services.auth.register({
      email: `native-${tag()}@old.test`,
      password: 'native-correct-horse',
    })
    const wrong = await login(s, native.customer.email, 'wrong-password')
    await fake.close()
    const down = await login(s, `down-${tag()}@old.test`, 'old-platform-password')
    const envelope = (a: typeof wrong) => ({
      status: a.status,
      code: a.body.error?.code,
      message: a.body.error?.message,
      keys: Object.keys(a.body).sort(),
      errorKeys: Object.keys(a.body.error ?? {}).sort(),
    })

    expect([
      signedIn.status,
      signedIn.body.data?.customer?.email,
      typeof signedIn.body.data?.accessToken,
      signedIn.refreshCookie !== undefined,
    ]).toEqual([200, email, 'string', true])
    expect([profile.status, profileBody.data?.email, profileBody.data?.firstName]).toEqual([
      200,
      email,
      'Grace',
    ])
    expect(envelope(down)).toEqual(envelope(wrong))
    expect([down.status, down.body.error?.code]).toEqual([401, 'auth.invalid_credentials'])
    expect(fake.requests.map((r) => (bodyOf(r) as { email: string }).email)).toEqual([email])
  }, 30_000)
})

describe('AC-11: a refusal that asked nobody waits as long as one that asked', () => {
  // Defect: the store's own service answers a native wrong password without the wait, or waits the default, twice the
  // sample or some time of its own beside it. The time itself is held only to a lower bound, and each wait to the
  // delay it asked for and the time the seeds took: a busy machine only makes both easier to meet.
  it('AC-11: with the old platform answering valid: false after 800 ms and five sign-ins seeding the samples, each of three refusals over HTTP for a native wrong password takes at least those 800 ms, waits once and no longer than the seeds took, sends the old platform nothing, and answers as an unknown address’s does', async () => {
    const { s, fake } = await storeWithOldPlatform()
    fake.reply = async () => {
      await new Promise((resolve) => setTimeout(resolve, OLD_PLATFORM_MS))
      return VALID_FALSE
    }
    const native = await s.k.services.auth.register({
      email: `native-${tag()}@old.test`,
      password: 'native-correct-horse',
    })
    const seeding = performance.now()
    const seeds = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        refusalOf(s.k.app.services.auth.login(`seed-${i}-${tag()}@old.test`, 'old-or-wrong')),
      ),
    )
    // No sample is longer than the batch; 1 ms more for a sample's whole-millisecond clock.
    const longest = Math.ceil(performance.now() - seeding) + 1

    const { result: refusals, delays } = await timersDuring(async () => {
      const out: Array<{ ms: number; status: number; body: unknown }> = []
      for (let i = 0; i < 3; i += 1) {
        const started = performance.now()
        const { status, body } = await login(s, native.customer.email, 'wrong-password')
        out.push({ ms: performance.now() - started, status, body })
      }
      return out
    })
    const asked = fake.requests.length
    // Asked last, so its check is no sample of the refusals above.
    const unknown = await login(s, `unknown-${tag()}@old.test`, 'old-or-wrong')

    expect(seeds).toEqual(Array<string>(5).fill(REFUSED))
    expect([unknown.status, unknown.body.error?.code]).toEqual([401, 'auth.invalid_credentials'])
    expect(refusals.map((r) => [r.status, r.body])).toEqual(
      refusals.map(() => [unknown.status, unknown.body]),
    )
    expect([asked, fake.requests.length]).toEqual([5, 6])
    expect(
      Math.min(...refusals.map((r) => r.ms)),
      `native refusals: ${refusals.map((r) => Math.round(r.ms)).join(', ')} ms`,
    ).toBeGreaterThanOrEqual(OLD_PLATFORM_MS)
    const waits = delays.filter((ms) => ms >= 100 && ms <= 20_000)
    expect(waits, 'the waits of three native refusals').toHaveLength(3)
    expect(Math.max(...waits), `waits: ${waits.join(', ')} ms`).toBeLessThanOrEqual(longest)
  }, 60_000)
})
