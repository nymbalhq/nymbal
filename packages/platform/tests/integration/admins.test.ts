import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { account, addAdmin, untouched } from '../support/admins.js'
import { createKernel } from '../support/kernel.js'
import {
  delivered,
  openPasswordStore,
  said,
  type OpenStore,
  type PasswordStore,
} from '../support/password-reset.js'
import { adminsSuite } from '../support/suites/admins.js'

// The store's admins on SQLite, and Add on a store that could not mail the link.

const open: OpenStore = (opts) => createKernel({ dialect: 'sqlite', ...opts })

adminsSuite('sqlite', { open, propertyRuns: 15 })

/** A store whose email slot is the native adapter, which only logs. */
const openWithoutMail: OpenStore = ({ configure, logger }) =>
  createKernel({
    dialect: 'sqlite',
    logger,
    configure: (config) => {
      const configured = configure(config)
      return {
        ...configured,
        commerce: { ...configured.commerce, email: config.commerce.email },
      }
    },
  })

describe('Add on a store that cannot mail the link', () => {
  // Defect: the person's password is replaced and their sessions end, and no link ever comes.
  it('AC-5: with store.url unset, or with no mail provider, adding a new address or a shopper’s is refused with 409 and nothing is written or sent; without a provider the refusal names the command that adds one', async () => {
    const stores: Array<[string, () => Promise<PasswordStore>]> = [
      ['no url', () => openPasswordStore(open, { storeUrl: null })],
      ['no provider', () => openPasswordStore(openWithoutMail)],
    ]
    const refusals: unknown[] = []
    const messages: string[] = []
    for (const [store, opened] of stores) {
      const s = await opened()
      try {
        const owner = await account(s, 'owner', ['admin'])
        const shopper = await account(s, 'shopper', ['customer'])
        await delivered(s)
        const before = await untouched(s, [owner, shopper])

        const existing = await addAdmin(s, owner, shopper.email)
        const fresh = await addAdmin(s, owner, `new-${randomUUID().slice(0, 8)}@admins.test`)

        refusals.push([store, said(existing), said(fresh)])
        messages.push(String(existing.body.error?.message))
        await delivered(s)
        expect(await untouched(s, [owner, shopper]), store).toEqual(before)
      } finally {
        await s.close()
      }
    }

    const unset = [409, 'admins.store_url_unset']
    const noMail = [409, 'admins.mail_not_set_up']
    expect(refusals).toEqual([
      ['no url', unset, unset],
      ['no provider', noMail, noMail],
    ])
    expect(messages[1]).toContain('nymbal admin add')
  }, 60_000)
})
