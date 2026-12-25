import { randomUUID } from 'node:crypto'
import bcrypt from 'bcryptjs'
import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Role } from '@nymbalhq/types'
import { DUMMY_PASSWORD } from '../../../src/services/auth-service.js'
import {
  account,
  addAdmin,
  adminGate,
  listAdmins,
  removeAdmin,
  storedAdmins,
  untouched,
  type ListedAdmin,
} from '../admins.js'
import type { Dialect } from '../kernel.js'
import {
  change,
  customerRowOf,
  delivered,
  liveRefreshOf,
  login,
  mailedToken,
  refresh,
  RESET_MAIL,
  reset,
  resetMailsTo,
  said,
  tokenIn,
  type Answer,
  type OpenStore,
  type PasswordStore,
  type Shopper,
} from '../password-reset.js'
import { writeRaw } from '../raw.js'
import { rolesColumn } from '../security.js'
import { setVerification } from '../unconfirmed-accounts.js'
import {
  customerIdOf,
  EXISTS_MAIL,
  openVerificationStore,
  register,
  verificationOf,
  verify,
  verifyMailsTo,
  verifyTokenIn,
} from '../verification.js'

// The store's admins on one dialect, over HTTP: listed, added by email and removed. The store delivers mail and asks a
// sign-up to confirm its address, so an added person's only way in is the link mailed to them.

export interface AdminsSuiteOptions {
  open: OpenStore
  propertyRuns: number
}

const sorted = (roles: string[]): string[] => [...roles].sort()

export function adminsSuite(dialect: Dialect, options: AdminsSuiteOptions): void {
  describe(`the store's admins (${dialect})`, () => {
    let s: PasswordStore
    let owner: Shopper

    beforeAll(async () => {
      s = await openVerificationStore(options.open)
      owner = await account(s, 'owner', ['admin'])
    }, 60_000)

    afterAll(async () => {
      await s?.close()
    })

    // Defect: a dialect's role predicate misses a row or takes a shopper's; a route is open to a shopper or a guest.
    it('AC-1: the list is exactly the customers whose roles include admin, the caller marked as you; a guest gets 401 and a shopper 403 on the list, Add and Remove, and the admins stay the same', async () => {
      const shopperToo = await account(s, 'both', ['customer', 'admin'])
      const shopper = await account(s, 'admin', ['customer'])
      const before = await storedAdmins(s)

      const listed = await listAdmins(s, owner)
      const refusals: unknown[] = []
      for (const caller of [undefined, shopper]) {
        refusals.push([
          said(await listAdmins(s, caller)),
          said(await addAdmin(s, caller, shopper.email)),
          said(await removeAdmin(s, caller, shopperToo.customerId)),
        ])
      }

      expect(listed.status, listed.text).toBe(200)
      const { admins } = listed.body.data as unknown as { admins: ListedAdmin[] }
      expect([...admins].sort((a, b) => (a.id < b.id ? -1 : 1))).toEqual(
        before.map((row) => ({ ...row, you: row.id === owner.customerId })),
      )
      expect(refusals).toEqual([
        Array(3).fill([401, 'auth.unauthorized']),
        Array(3).fill([403, 'auth.forbidden']),
      ])
      expect(await storedAdmins(s)).toEqual(before)
    })

    // Defect: the new admin has a guessable password or the imported marker, or the mail goes elsewhere or not at all.
    it('AC-2: adding an address with no account makes one admin no password signs in and mails it one reset link and no welcome; the link sets a password that signs in to the admin', async () => {
      const email = `new-${randomUUID().slice(0, 8)}@admins.test`
      const customersBefore = await s.raw.count('customers')
      const mailsBefore = s.mail.sent.length

      const added = await addAdmin(s, owner, email)
      expect(added.status, added.text).toBe(201)
      await delivered(s)

      expect(await s.raw.count('customers')).toBe(customersBefore + 1)
      const id = await customerIdOf(s, email)
      expect(await rolesColumn(s.raw, id)).toEqual(['admin'])
      const { password_hash: hash } = await customerRowOf(s, id)
      expect(hash, 'a hash of the store’s own').toMatch(/^\$2[aby]\$/)
      const guesses = [email, email.split('@')[0]!, 'nymbal-admin-dev', DUMMY_PASSWORD, hash]
      const refused: number[] = []
      for (const guess of guesses) refused.push((await login(s, email, guess)).status)
      expect(refused).toEqual(guesses.map(() => 401))
      expect(s.mail.sent.slice(mailsBefore).map((m) => [m.template, m.to])).toEqual([
        [RESET_MAIL, email],
      ])

      const token = tokenIn(resetMailsTo(s, email)[0])
      expect(added.text, 'the adder never sees the link').not.toContain(token)
      const password = `chosen-${randomUUID()}`
      expect((await reset(s, token, password)).status).toBe(200)
      const signedIn = await login(s, email, password)
      expect(signedIn.status, signedIn.text).toBe(200)
      expect(await adminGate(s, signedIn.body.data!.accessToken!)).toBe(200)
    })

    // Defect: whoever registered the address first keeps a way in and is now an admin at a mailbox not theirs.
    it('AC-3: adding an address that has an account, confirmed or pending, keeps its other roles and refuses its old password, session and reset link; a pending one stays pending until the new link is used', async () => {
      const roles: Role[] = ['customer', 'guest']
      for (const pending of [false, true]) {
        const first = await account(s, pending ? 'pending' : 'confirmed', roles)
        const oldLink = await mailedToken(s, first.email)
        if (pending) await setVerification(s, first.customerId, 'pending')
        const verification = await verificationOf(s, first.customerId)

        const added = await addAdmin(s, owner, first.email.toUpperCase())
        expect(added.status, added.text).toBe(201)
        await delivered(s)

        // Sign-in refuses a pending account whatever its password, so the stored hash says whose password it holds.
        const { password_hash: hash } = await customerRowOf(s, first.customerId)
        expect({
          roles: sorted(await rolesColumn(s.raw, first.customerId)),
          holdsTheirPassword: bcrypt.compareSync(first.password, hash),
          password: (await login(s, first.email, first.password)).status,
          session: (await refresh(s, first.refreshToken)).status,
          link: said(await reset(s, oldLink, `theirs-${randomUUID()}`)),
          verification: await verificationOf(s, first.customerId),
        }).toEqual({
          roles: sorted([...roles, 'admin']),
          holdsTheirPassword: false,
          password: 401,
          session: 401,
          link: [400, 'auth.reset_link_invalid'],
          verification,
        })

        const mails = resetMailsTo(s, first.email)
        expect(mails.length, 'the old link’s mail and the new one’s').toBe(2)
        const password = `chosen-${randomUUID()}`
        expect((await reset(s, tokenIn(mails[1]), password)).status).toBe(200)
        expect(await verificationOf(s, first.customerId)).toBe(pending ? 'verified' : verification)
        const signedIn = await login(s, first.email, password)
        expect(signedIn.status, signedIn.text).toBe(200)
        expect(await adminGate(s, signedIn.body.data!.accessToken!)).toBe(200)
      }
    })

    // Defect: a stranger who signs up at a new admin's address before its link is used chooses the admin's password.
    it("a sign-up at an address just added as an admin writes nothing and mails no confirmation, so after its owner uses every link they were mailed the stranger's password signs nobody in", async () => {
      const email = `taken-${randomUUID().slice(0, 8)}@admins.test`
      const added = await addAdmin(s, owner, email)
      expect(added.status, added.text).toBe(201)
      await delivered(s)
      const id = await customerIdOf(s, email)
      const row = await customerRowOf(s, id)
      const mailsBefore = s.mail.sent.length

      const stranger = `stranger-${randomUUID()}`
      const signUp = await register(s, { email, password: stranger })
      expect(signUp.status, signUp.text).toBe(202)
      await delivered(s)
      const mails = s.mail.sent.slice(mailsBefore).map((m) => [m.template, m.to])
      const unchanged = (await customerRowOf(s, id)).password_hash === row.password_hash

      const confirmations: number[] = []
      for (const mail of verifyMailsTo(s, email)) {
        confirmations.push((await verify(s, verifyTokenIn(mail))).status)
      }
      const beforeReset = (await login(s, email, stranger)).status
      const password = `chosen-${randomUUID()}`
      const set = (await reset(s, tokenIn(resetMailsTo(s, email)[0]), password)).status
      const afterReset = (await login(s, email, stranger)).status
      const theirs = await login(s, email, password)

      expect({ mails, unchanged, confirmations, beforeReset, set, afterReset }).toEqual({
        mails: [[EXISTS_MAIL, email]],
        unchanged: true,
        confirmations: [],
        beforeReset: 401,
        set: 200,
        afterReset: 401,
      })
      expect(theirs.status, theirs.text).toBe(200)
      expect(await adminGate(s, theirs.body.data!.accessToken!)).toBe(200)
    })

    // Defect: a password checked before the Add is written after it, or a session started from it outlives the Add, so
    // whoever held the shopper's old password holds the new admin.
    it("a sign-in or a password change whose old password was checked before an Add of the address committed is refused as a wrong password and leaves no live session; the new admin's own change and sign-in work", async () => {
      const attempts = {
        login: (who: Shopper) => login(s, who.email, who.password),
        change: (who: Shopper) => change(s, who.accessToken, who.password, `next-${who.password}`),
      }
      for (const [via, attempt] of Object.entries(attempts)) {
        const shopper = await account(s, via, ['customer'])
        // The Add runs once, right after the request reads the shopper's row and before it compares the password.
        const read = s.k.store.read.bind(s.k.store)
        let added: Answer | undefined
        const spy = vi.spyOn(s.k.store, 'read').mockImplementation((async (fn) => {
          const row = await read(fn)
          if (added === undefined && (row as { id?: unknown } | null)?.id === shopper.customerId) {
            added = await addAdmin(s, owner, shopper.email)
          }
          return row
        }) as typeof s.k.store.read)
        const answer = await attempt(shopper).finally(() => spy.mockRestore())
        await delivered(s)

        const { password_hash: hash } = await customerRowOf(s, shopper.customerId)
        expect({
          added: added?.status,
          answer: said(answer),
          holdsAPasswordTheyKnow: [shopper.password, `next-${shopper.password}`].some((p) =>
            bcrypt.compareSync(p, hash),
          ),
          signIns: [
            (await login(s, shopper.email, shopper.password)).status,
            (await login(s, shopper.email, `next-${shopper.password}`)).status,
          ],
          liveSessions: await liveRefreshOf(s, shopper.customerId),
          refresh: (await refresh(s, shopper.refreshToken)).status,
        }).toEqual({
          added: 201,
          answer:
            via === 'login'
              ? [401, 'auth.invalid_credentials']
              : [400, 'auth.current_password_invalid'],
          holdsAPasswordTheyKnow: false,
          signIns: [401, 401],
          liveSessions: [],
          refresh: 401,
        })

        const chosen = `chosen-${randomUUID()}`
        expect(
          (await reset(s, tokenIn(resetMailsTo(s, shopper.email).at(-1)), chosen)).status,
        ).toBe(200)
        const first = await login(s, shopper.email, chosen)
        expect(first.status, first.text).toBe(200)
        const changed = await change(s, first.body.data!.accessToken!, chosen, `${chosen}-2`)
        expect(changed.status, changed.text).toBe(200)
        const again = await login(s, shopper.email, `${chosen}-2`)
        expect(again.status, again.text).toBe(200)
        expect(await adminGate(s, again.body.data!.accessToken!)).toBe(200)
      }
    })

    // Defect: a removed admin renews, signs back in as admin, or adds themselves back inside the token's lifetime.
    it('AC-4: a removed admin keeps their password and other roles, cannot refresh, signs in to a 403 from the admin, and the token they still hold gets 403 on Add and Remove', async () => {
      const cases: Array<{ roles: Role[]; left: Role[] }> = [
        { roles: ['admin'], left: ['customer'] },
        { roles: ['customer', 'guest', 'admin'], left: ['customer', 'guest'] },
      ]
      for (const { roles, left } of cases) {
        const colleague = await account(s, 'colleague', roles)
        const others = (await storedAdmins(s)).filter((a) => a.id !== colleague.customerId)

        const removed = await removeAdmin(s, owner, colleague.customerId)
        expect(removed.status, removed.text).toBe(200)

        expect(sorted(await rolesColumn(s.raw, colleague.customerId))).toEqual(sorted(left))
        expect((await refresh(s, colleague.refreshToken)).status).toBe(401)
        const again = await login(s, colleague.email, colleague.password)
        expect(again.status, again.text).toBe(200)
        expect(await adminGate(s, again.body.data!.accessToken!)).toBe(403)
        expect([
          said(await addAdmin(s, colleague, colleague.email)),
          said(await removeAdmin(s, colleague, owner.customerId)),
        ]).toEqual([
          [403, 'auth.forbidden'],
          [403, 'auth.forbidden'],
        ])
        expect(await storedAdmins(s)).toEqual(others)
      }
    })

    // Defect: adding an admin again resets a colleague's password, or a refused call still ends a session.
    it('AC-5: removing yourself, adding an admin again, removing someone who is not an admin and an invalid email are refused, with no row, session, event or mail changed', async () => {
      const colleague = await account(s, 'colleague', ['admin'])
      const shopper = await account(s, 'shopper', ['customer'])
      await delivered(s)
      const accounts = [owner, colleague, shopper]
      const before = await untouched(s, accounts)

      const self = await removeAdmin(s, owner, owner.customerId)
      const twice = await addAdmin(s, owner, colleague.email)
      const notAdmin = await removeAdmin(s, owner, shopper.customerId)
      const nobody = await removeAdmin(s, owner, randomUUID())
      const invalid = await addAdmin(s, owner, 'not-an-address')

      expect([self, twice, notAdmin, nobody].map(said)).toEqual([
        [409, 'admins.cannot_remove_self'],
        [409, 'admins.already_admin'],
        [404, 'admins.not_found'],
        [404, 'admins.not_found'],
      ])
      expect(invalid.status, invalid.text).toBe(400)
      await delivered(s)
      expect(await untouched(s, accounts)).toEqual(before)
    })

    // Defect: the last admin can be removed, by themselves or by someone whose own role has gone. The store of its own
    // has no admin but these three; each signed in as an admin, so a removed one still calls with an admin's token.
    it('AC-5: property: after any sequence of Add and Remove by three people, one who is an admin changes exactly the one they name, one who is not changes nothing, and at least one admin remains', async () => {
      const own = await openVerificationStore(options.open)
      try {
        const people: Shopper[] = []
        for (const tag of ['ada', 'bea', 'cat']) people.push(await account(own, tag, ['admin']))
        const person = fc.nat({ max: people.length - 1 })
        const step = fc.record({ by: person, op: fc.constantFrom('add', 'remove'), on: person })
        await fc.assert(
          fc.asyncProperty(
            fc.subarray([0, 1, 2], { minLength: 1 }),
            fc.array(step, { minLength: 1, maxLength: 6 }),
            async (start, steps) => {
              const admins = new Set(start)
              for (const [i, { customerId }] of people.entries()) {
                await writeRaw(own.k, 'UPDATE customers SET roles = ? WHERE id = ?', [
                  JSON.stringify([admins.has(i) ? 'admin' : 'customer']),
                  customerId,
                ])
              }
              for (const { by, op, on } of steps) {
                const allowed =
                  admins.has(by) && (op === 'add' ? !admins.has(on) : by !== on && admins.has(on))
                const answer =
                  op === 'add'
                    ? await addAdmin(own, people[by], people[on]!.email)
                    : await removeAdmin(own, people[by], people[on]!.customerId)
                if (allowed && op === 'add') admins.add(on)
                if (allowed && op === 'remove') admins.delete(on)

                const label = `${by} ${op} ${on}: ${answer.text}`
                expect(answer.status < 300, label).toBe(allowed)
                const stored = (await storedAdmins(own)).map((a) => a.id)
                expect(stored, label).toEqual([...admins].map((i) => people[i]!.customerId).sort())
                expect(stored.length, label).toBeGreaterThanOrEqual(1)
              }
            },
          ),
          {
            numRuns: options.propertyRuns,
            examples: [
              [
                [0, 1],
                [
                  { by: 0, op: 'remove', on: 1 },
                  { by: 1, op: 'remove', on: 0 },
                  { by: 1, op: 'add', on: 1 },
                  { by: 0, op: 'remove', on: 0 },
                ],
              ],
            ],
          },
        )
      } finally {
        await own.close()
      }
    }, 180_000)
  })
}
