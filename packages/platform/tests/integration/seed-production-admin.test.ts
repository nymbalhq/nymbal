import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runSeed } from '../../src/seed/run.js'
import { createKernel, type Kernel } from '../support/kernel.js'

// The seed's admin password comes from NYMBAL_ADMIN_PASSWORD, with a published default for development. In production,
// or with a public NYMBAL_PUBLIC_URL, runSeed itself refuses the default, whoever calls it, before it writes a row.

let k: Kernel
beforeEach(async () => {
  k = await createKernel({ dialect: 'sqlite' })
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await k.close()
})

const seed = () =>
  runSeed({
    config: k.config,
    commandStore: k.store,
    documentStore: k.documentStore,
    eventBus: k.eventBus,
    logger: k.logger,
    version: '0.0.0',
  })

describe('runSeed and the development admin password', () => {
  it('in production or at a public origin an unset, blank or default password is refused with nothing written; outside it the same store then seeds one admin', async () => {
    vi.stubEnv('NYMBAL_PUBLIC_URL', undefined)
    vi.stubEnv('NODE_ENV', 'production')
    for (const password of [undefined, '', '  ', 'nymbal-admin-dev']) {
      vi.stubEnv('NYMBAL_ADMIN_PASSWORD', password)
      await expect(seed(), `password ${JSON.stringify(password)}`).rejects.toMatchObject({
        code: 'config.production_default_admin_password',
        context: { variable: 'NYMBAL_ADMIN_PASSWORD' },
      })
    }

    // Without NODE_ENV, a public origin alone makes the store live; a loopback one does not.
    vi.stubEnv('NODE_ENV', undefined)
    vi.stubEnv('NYMBAL_ADMIN_PASSWORD', undefined)
    vi.stubEnv('NYMBAL_PUBLIC_URL', 'https://shop.example.com')
    await expect(seed(), 'with a public NYMBAL_PUBLIC_URL').rejects.toMatchObject({
      code: 'config.production_default_admin_password',
    })

    // A row left by a refused seed would make this one skip as already seeded.
    vi.stubEnv('NODE_ENV', 'development')
    vi.stubEnv('NYMBAL_PUBLIC_URL', 'http://127.0.0.1:3001')
    const result = await seed()
    expect(result).toMatchObject({ alreadySeeded: false, admins: 1, live: false })
    expect(result.variants).toBeGreaterThanOrEqual(result.products)
  }, 60_000)
})
