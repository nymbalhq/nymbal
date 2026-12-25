import type bcrypt from 'bcryptjs'
import { describe, expect, it, vi } from 'vitest'
import { createCommandStore } from '../db/command-store.js'
import { runMigrations } from '../db/migrate.js'
import { InMemoryDocumentStore } from '../document-store/in-memory.js'
import { InProcessEventBus } from '../event-bus/in-process.js'
import { createEventPublisher, createRelay } from '../index.js'
import { createLogger } from '../logger.js'
import { buildRepositories } from '../repositories/index.js'
import { wirePublisher } from '../tests/publisher.js'
import { createAuthService, PASSWORD_HASH_ROUNDS } from './auth-service.js'

// Under `required` a sign-up answers in one time whatever the address: it hashes the password at the store's cost on
// every path, so a taken address (pending or confirmed) is not answered a bcrypt round sooner than a new one. The
// rounds are counted by a delegating mock of bcryptjs as each finishes, so a hash the answer did not wait for is not
// counted; nothing is timed.

const spent = vi.hoisted(() => ({ hashes: [] as number[], compares: 0 }))

vi.mock('bcryptjs', async (importOriginal) => {
  const real = ((await importOriginal()) as { default: typeof bcrypt }).default
  const wrapped = {
    ...real,
    async hash(password: string, rounds: number) {
      const hashed = await real.hash(password, rounds)
      spent.hashes.push(real.getRounds(hashed))
      return hashed
    },
    async compare(password: string, hash: string) {
      const ok = await real.compare(password, hash)
      spent.compares += 1
      return ok
    },
  }
  return { ...wrapped, default: wrapped }
})

const PASSWORD = 'sign-up-timing-correct-horse'

async function setup() {
  const commandStore = createCommandStore(
    // @ts-expect-error minimal config
    { infrastructure: { commandStore: 'sqlite' }, store: { name: 'test', currency: 'GBP' } },
    { sqlitePath: ':memory:' },
  )
  await runMigrations(commandStore, {
    migrationsRoot: new URL('../../migrations', import.meta.url).pathname,
  })
  const logger = createLogger({ pretty: false, level: 'error' })
  const eventBus = new InProcessEventBus({ logger })
  const repos = buildRepositories(commandStore, new InMemoryDocumentStore({ sweepIntervalMs: 0 }))
  const { publisher } = wirePublisher(
    { createEventPublisher, createRelay },
    { store: commandStore, eventLog: repos.eventLog, eventBus, logger },
  )
  const auth = createAuthService({
    repos,
    publisher,
    logger,
    jwtSecret: 'test-secret-32-characters-long-x',
    accessTtl: '15m',
    refreshTtl: '7d',
    verification: 'required',
  })
  return { auth, repos, commandStore }
}

/** How a call settled (resolved, or what it threw) and the bcrypt work finished by then. */
async function workOf(call: () => Promise<unknown>) {
  spent.hashes = []
  spent.compares = 0
  const settled = await call().then(
    () => 'resolved',
    (error: unknown) => `threw ${String(error)}`,
  )
  return { settled, hashes: [...spent.hashes], compares: spent.compares }
}

describe('AC-3: a sign-up spends one bcrypt round whatever the address', () => {
  // Defect: the existing path skips the hash, so the 202 comes back a bcrypt round sooner for a taken address.
  it('AC-3: a signUp for a new address, for a pending one and for a confirmed one each resolves having finished one hash at the store’s cost and no compare', async () => {
    const { auth, repos, commandStore } = await setup()
    try {
      const signUp = (email: string) => () => auth.signUp({ email, password: PASSWORD })
      await signUp('pending@timing.test')()
      await signUp('confirmed@timing.test')()
      const confirmedRow = await commandStore.read((tx) =>
        repos.customer.findByEmail(tx, 'confirmed@timing.test'),
      )
      await auth.markVerified(confirmedRow!.id)

      const work = {
        new: await workOf(signUp('new@timing.test')),
        pending: await workOf(signUp('pending@timing.test')),
        confirmed: await workOf(signUp('confirmed@timing.test')),
      }

      expect(work.new).toEqual({ settled: 'resolved', hashes: [PASSWORD_HASH_ROUNDS], compares: 0 })
      expect([work.pending, work.confirmed]).toEqual([work.new, work.new])
    } finally {
      await commandStore.close()
    }
  }, 60_000)
})
