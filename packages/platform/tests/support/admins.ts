import { randomUUID } from 'node:crypto'
import bcrypt from 'bcryptjs'
import { expect } from 'vitest'
import type { Role } from '@nymbalhq/types'
import { eventRows } from './outbox.js'
import { call, login, type Answer, type PasswordStore, type Shopper } from './password-reset.js'
import { accountStateOf } from './verification.js'
import { unaudited } from './write-audit.js'

// What the tests of the store's admins share: accounts of any roles signed in over HTTP, the three admin routes as a
// caller's token makes them, and the admins as a second connection reads them from the customers table.

export const ADMINS = '/api/admin/admins'

export interface ListedAdmin {
  id: string
  email: string
  you: boolean
}

/** An account inserted with `roles`, never asked to confirm, signed in once: its token carries those roles. */
export async function account(s: PasswordStore, tag: string, roles: Role[]): Promise<Shopper> {
  const customerId = randomUUID()
  const email = `${tag}-${randomUUID().slice(0, 8)}@admins.test`
  const password = `correct-horse-${randomUUID().slice(0, 8)}`
  const now = new Date()
  await unaudited(() =>
    s.k.store.transaction((tx) =>
      s.k.repos.customer.insert(tx, {
        id: customerId,
        email,
        passwordHash: bcrypt.hashSync(password, 4),
        roles,
        createdAt: now,
        updatedAt: now,
      }),
    ),
  )
  const answer = await login(s, email, password)
  expect(answer.status, `login ${email}: ${answer.text}`).toBe(200)
  return {
    customerId,
    email,
    password,
    accessToken: answer.body.data!.accessToken!,
    refreshToken: answer.refreshCookie!,
  }
}

type Caller = Pick<Shopper, 'accessToken'> | undefined
const as = (by: Caller) => (by === undefined ? {} : { bearer: by.accessToken })

export const listAdmins = (s: PasswordStore, by: Caller): Promise<Answer> =>
  call(s, 'GET', ADMINS, undefined, as(by))

export const addAdmin = (s: PasswordStore, by: Caller, email: string): Promise<Answer> =>
  call(s, 'POST', ADMINS, { email }, as(by))

export const removeAdmin = (s: PasswordStore, by: Caller, id: string): Promise<Answer> =>
  call(s, 'DELETE', `${ADMINS}/${id}`, undefined, as(by))

/** What the admin app's own gate answers a token: 200 for an admin's, 403 for anyone else's. */
export const adminGate = async (s: PasswordStore, accessToken: string): Promise<number> =>
  (await call(s, 'GET', '/api/admin/me', undefined, { bearer: accessToken })).status

/** The admins as stored: the customers whose roles column holds `admin`, by id. */
export async function storedAdmins(
  s: PasswordStore,
): Promise<Array<{ id: string; email: string }>> {
  const rows = await s.raw.rows<{ id: string; email: string; roles: string | string[] }>(
    'SELECT id, email, roles FROM customers',
  )
  return rows
    .filter(({ roles }) =>
      (typeof roles === 'string' ? (JSON.parse(roles) as string[]) : roles).includes('admin'),
    )
    .map(({ id, email }) => ({ id, email }))
    .sort((a, b) => (a.id < b.id ? -1 : 1))
}

/** All a refused Add or Remove must leave as it was: the accounts' rows and credentials, every event and every mail. */
export async function untouched(s: PasswordStore, accounts: Shopper[]) {
  const states = []
  for (const { customerId } of accounts) states.push(await accountStateOf(s, customerId))
  return {
    states,
    customers: await s.raw.count('customers'),
    events: (await eventRows(s.raw)).length,
    mails: s.mail.attempts.length,
  }
}
