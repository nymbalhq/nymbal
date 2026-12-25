import { v7 as uuidv7 } from 'uuid'
import bcrypt from 'bcryptjs'
const { hash: bcryptHash, compare: bcryptCompare } = bcrypt
import { SignJWT, jwtVerify, type JWTPayload } from 'jose'
import { createHash, randomBytes } from 'node:crypto'
import { z } from 'zod'
import {
  AuthError,
  EVT_CUSTOMER_CREATED,
  EVT_CUSTOMER_PASSWORD_RESET_REQUESTED,
  EVT_CUSTOMER_REGISTERED_AGAIN,
  EVT_CUSTOMER_UPDATED,
  EVT_CUSTOMER_VERIFICATION_REQUESTED,
  HttpError,
  ValidationError,
  type Customer,
  type CustomerAddress,
  type CustomerSession,
  type Logger,
  type Role,
} from '@nymbalhq/types'
import { audit } from '../audit/audit.js'
import type { Tx } from '../db/command-store.js'
import { withoutQueryParams } from '../db/query-error.js'
import type { Repositories } from '../repositories/index.js'
import type { CustomerWithHash } from '../repositories/customer.js'
import type { EventPublisher } from '../events/publisher.js'
import { toCustomerSnapshot } from '../history/views.js'
import {
  acceptLegacyHash,
  bcryptCandidate,
  bcryptUnits,
  checkLegacyPassword,
  DUMMY_PASSWORD_HASH_11,
  DUMMY_PASSWORD_HASH_12,
  DUMMY_PHPASS_SETTING,
  IMPORTED_NO_PASSWORD,
  isLegacyPasswordHash,
  LEGACY_PASSWORD_MAX_BYTES,
  legacyInput,
  legacyWindowOpen,
  NO_LEGACY_WORK,
  phpass,
  PHPASS_MAX_BYTES,
  wordpressHmac,
  type LegacyInput,
  type LegacyMaxCost,
  type LegacyRecipe,
  type LegacyWork,
} from './legacy-passwords.js'
import type { OldPlatformCheck, RemoteProfile } from './legacy-remote.js'
import { describeDevice } from './device-label.js'

export interface AuthTokens {
  accessToken: string
  refreshToken: string
  expiresIn: number
}

export interface RegisterInput {
  email: string
  password: string
  firstName?: string
  lastName?: string
  phone?: string
}

export interface CustomerJwtPayload extends JWTPayload {
  sub: string
  email: string
  roles: Role[]
  type: 'access' | 'refresh'
  jti?: string
  /** The session (sign-in) the token belongs to; absent on a token minted before sessions were named. */
  sid?: string
}

/** What the request that signs a customer in says about its client; the device label is made from it. */
export interface ClientInfo {
  userAgent?: string
}

export interface ImportCustomerInput {
  email: string
  firstName?: string
  lastName?: string
  phone?: string
  addresses?: CustomerAddress[]
  metadata?: Record<string, unknown>
}

export type VerificationPolicy = 'required' | 'off'

export interface AuthService {
  /** The sign-up policy the store runs: `required` asks a new address to follow a mailed link before it signs in. */
  readonly verification: VerificationPolicy
  /** The `off` policy's sign-up: a new address signs in at once; a taken one is refused. */
  register(
    input: RegisterInput,
    client?: ClientInfo,
  ): Promise<{ customer: Customer; tokens: AuthTokens }>
  /**
   * The `required` policy's sign-up, alike for every address: a new one gets a pending account and a confirmation
   * link, a pending one takes this register's password and names, and any other account's owner is told by mail.
   */
  signUp(input: RegisterInput): Promise<void>
  /** Confirms the address with a mailed link's token, once, and signs the customer in. */
  verifyEmail(
    token: string,
    client?: ClientInfo,
  ): Promise<{ customer: Customer; tokens: AuthTokens }>
  /** Mails a pending account's link again; any other address gets the same silence. */
  resendVerification(email: string): Promise<void>
  /** Support's send: a new link for a pending customer, whatever the age of the live one. */
  sendVerification(customerId: string): Promise<void>
  /** Support's confirm: a pending customer becomes verified; any other is answered as it is. */
  markVerified(customerId: string): Promise<Customer>
  login(
    email: string,
    password: string,
    client?: ClientInfo,
  ): Promise<{ customer: Customer; tokens: AuthTokens }>
  refresh(refreshToken: string): Promise<AuthTokens>
  /** Ends the session of a refresh token, every renewal of it included; any other token ends nothing. */
  logout(refreshToken: string): Promise<void>
  /** The customer's signed-in devices, most recently active first; `currentSessionId` marks the caller's. */
  listSessions(customerId: string, currentSessionId?: string): Promise<CustomerSession[]>
  /** Ends one session of the customer; false when the customer has no such session still signed in. */
  endSession(customerId: string, sessionId: string): Promise<boolean>
  /** Ends every session of the customer. */
  endAllSessions(customerId: string): Promise<void>
  verifyAccessToken(token: string): Promise<CustomerJwtPayload>
  importCustomer(input: ImportCustomerInput): Promise<Customer>
  /** Mails a reset link to a customer with this address; an address with none gets the same silence. */
  requestPasswordReset(email: string): Promise<void>
  /** Sets the password with a mailed link's token, once, ends every earlier session and signs the customer in. */
  resetPassword(
    token: string,
    password: string,
    client?: ClientInfo,
  ): Promise<{ customer: Customer; tokens: AuthTokens }>
  /** Sets a new password given the current one, ends every earlier session and starts a fresh one. */
  changePassword(
    customerId: string,
    currentPassword: string,
    newPassword: string,
    client?: ClientInfo,
  ): Promise<{ customer: Customer; tokens: AuthTokens }>
  /**
   * Attaches a password hash from the old platform to the customer with this email when they have no password of
   * their own yet (none, or an earlier imported hash); `dryRun` answers the same and writes nothing.
   */
  importLegacyPassword(input: ImportLegacyPasswordInput): Promise<ImportLegacyPasswordAnswer>
  /** The store's admins: the accounts whose roles include `admin`, oldest first. */
  listAdmins(): Promise<Customer[]>
  /**
   * Makes the address an admin, with an account made for it when it has none; its password is replaced and its
   * sessions and reset links end. Without `password` the new one is random and a reset link is mailed, so only a
   * reader of that mailbox signs in, and an address that is already an admin is refused. With `password` (the
   * operator's), that password is set, an unconfirmed address counts as confirmed, and nothing is mailed. Given
   * `actorId`, that account must still be an admin.
   */
  addAdmin(email: string, opts?: { actorId?: string; password?: string }): Promise<Customer>
  /** Takes the admin role from another admin and ends their sessions; `actorId` must still be an admin. */
  removeAdmin(actorId: string, customerId: string): Promise<Customer>
}

export interface ImportLegacyPasswordInput {
  email: string
  recipe: LegacyRecipe
  hash: string
  dryRun?: boolean
}

export type ImportLegacyPasswordAnswer = 'stored' | 'has-password' | 'unmatched' | 'unsupported'

export interface CreateAuthServiceDeps {
  repos: Repositories
  publisher: EventPublisher
  logger: Logger
  jwtSecret: string
  accessTtl: string
  refreshTtl: string
  issuer?: string
  /** `off` when absent. */
  verification?: VerificationPolicy
  /**
   * Imported password hashes are honoured while `now < until`; none are without an `until`. In that window `remote`
   * is asked about an address with no customer or no password here.
   */
  legacy?: { until?: Date; maxCost: LegacyMaxCost; remote?: OldPlatformCheck }
  /** How a refusal that asked the old platform nothing waits; a timer when absent. */
  sleep?: (ms: number) => Promise<void>
}

export function parseDurationToMs(s: string): number {
  const match = /^(\d+)(ms|s|m|h|d)$/.exec(s)
  if (!match) throw new ValidationError(`invalid duration: ${s}`)
  const qty = Number(match[1])
  switch (match[2]) {
    case 'ms':
      return qty
    case 's':
      return qty * 1000
    case 'm':
      return qty * 60 * 1000
    case 'h':
      return qty * 60 * 60 * 1000
    case 'd':
      return qty * 24 * 60 * 60 * 1000
    /* c8 ignore next 2 -- regex above only matches ms|s|m|h|d, making this unreachable */
    default:
      throw new ValidationError(`invalid duration unit: ${match[2]}`)
  }
}

export const PASSWORD_MIN_LENGTH = 8
export const PASSWORD_HASH_ROUNDS = 10

/**
 * A sign-in for an address with no password to check (no customer, or an imported one) compares against this hash, so
 * every sign-in spends one bcrypt round at the store's cost. It is public, so a compare against it never signs in.
 */
export const DUMMY_PASSWORD = 'nymbal-no-account-dummy-password'
export const DUMMY_PASSWORD_HASH = '$2a$10$shMtNq7SQZ.7xjfzjruJBOiZMT6DSloRzH9UxejqCKdO0C6Pl.VkW'

/** A refusal's padding compares, costliest first. */
const DUMMY_HASHES = [DUMMY_PASSWORD_HASH_12, DUMMY_PASSWORD_HASH_11, DUMMY_PASSWORD_HASH]

/** How long a mailed reset link sets a password. */
export const PASSWORD_RESET_TTL_MS = 15 * 60_000

/** How long a mailed confirmation link confirms the address. */
export const EMAIL_VERIFICATION_TTL_MS = 24 * 60 * 60_000

/** A shopper's register or resend mails a pending account's link again only once the live one is this old. */
export const VERIFICATION_REISSUE_MS = 15 * 60_000

/** The window an account's owner is told at most once in that someone registered their address. */
export const ACCOUNT_EXISTS_WINDOW_MS = 24 * 60 * 60_000

/**
 * How long after its first rotation a refresh token may be rotated again: two tabs restored together present one cookie
 * at once. The window is anchored at that first rotation and never slides.
 */
export const REFRESH_REUSE_WINDOW_MS = 30_000

function hashRefresh(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

export function hashResetToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

function checkPasswordLength(password: string): void {
  if (password.length < PASSWORD_MIN_LENGTH) {
    throw new ValidationError(`password must be ≥ ${PASSWORD_MIN_LENGTH} characters`)
  }
}

/** A 400, not a 401: the SDK answers a 401 with a refresh and a resend. One answer for unknown, used and expired. */
function resetLinkInvalid(): HttpError {
  return new HttpError(400, 'This reset link is no longer valid. Ask for a new one.', {
    code: 'auth.reset_link_invalid',
  })
}

function verifyLinkInvalid(): HttpError {
  return new HttpError(400, 'This confirmation link is no longer valid. Ask for a new one.', {
    code: 'auth.verify_link_invalid',
  })
}

function customerNotFound(customerId: string): HttpError {
  return new HttpError(404, `Customer not found: ${customerId}`, { code: 'customers.not_found' })
}

/** An admin's address as Add takes it, shared by the route's body and the command so both refuse the same. */
export const ADMIN_EMAIL = z
  .string()
  .trim()
  .max(254)
  .email('Enter a full email address, such as name@example.com')

/** The refusals a register makes before it looks the address up, so they never depend on the account. */
function checkRegisterInput(input: RegisterInput): void {
  if (!input.email.includes('@')) throw new ValidationError('invalid email')
  checkPasswordLength(input.password)
}

function currentPasswordInvalid(): HttpError {
  return new HttpError(400, 'The current password is not correct.', {
    code: 'auth.current_password_invalid',
  })
}

/** Whether the customer holds a native password a sign-in can be checked against. */
function hasPassword(customer: CustomerWithHash | null): customer is CustomerWithHash {
  return (
    customer !== null &&
    customer.passwordHash !== IMPORTED_NO_PASSWORD &&
    !isLegacyPasswordHash(customer.passwordHash)
  )
}

function accountExists(): AuthError {
  return new AuthError('invalid_credentials', 'An account with this email already exists')
}

function invalidCredentials(): AuthError {
  return new AuthError('invalid_credentials', 'Invalid email or password')
}

function stripPassword(c: Customer & { passwordHash: string }): Customer {
  const { passwordHash: _pw, ...rest } = c
  return rest
}

export function createAuthService(deps: CreateAuthServiceDeps): AuthService {
  const { repos, publisher, logger, jwtSecret, accessTtl, refreshTtl } = deps
  const verification = deps.verification ?? 'off'
  const legacyUntil = deps.legacy?.until
  const maxCost = deps.legacy?.maxCost ?? 10
  const remote = deps.legacy?.remote
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const { store } = repos.customer
  const issuer = deps.issuer ?? 'nymbal'
  const secretKey = new TextEncoder().encode(jwtSecret)
  const accessTtlMs = parseDurationToMs(accessTtl)
  const refreshTtlMs = parseDurationToMs(refreshTtl)

  /** Its own jti: the other claims are whole seconds, so two minted in one second for one customer would be one. */
  async function mintAccess(customer: CustomerWithHash, sid: string): Promise<string> {
    return new SignJWT({
      sub: customer.id,
      email: customer.email,
      roles: customer.roles,
      type: 'access',
      sid,
    } satisfies CustomerJwtPayload)
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      .setJti(uuidv7())
      .setIssuer(issuer)
      .setExpirationTime(new Date(Date.now() + accessTtlMs))
      .sign(secretKey)
  }

  async function mintRefresh(customer: Customer, jti: string, sid: string): Promise<string> {
    return new SignJWT({
      sub: customer.id,
      email: customer.email,
      roles: ['customer'],
      type: 'refresh',
      jti,
      sid,
    } satisfies CustomerJwtPayload)
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      .setJti(jti)
      .setIssuer(issuer)
      .setExpirationTime(new Date(Date.now() + refreshTtlMs))
      .sign(secretKey)
  }

  /**
   * Starts a session: its first refresh token's row names it, when it began and the device it began on. `customer` is
   * the row as the caller checked or wrote it; once a write since (a reset, or an Add as admin) replaced its hash, no
   * session starts and the caller's `refused` is thrown.
   */
  async function issueTokens(
    customer: CustomerWithHash,
    client: ClientInfo | undefined,
    refused: () => Error,
  ): Promise<AuthTokens> {
    const jti = uuidv7()
    const sessionId = uuidv7()
    const refreshToken = await mintRefresh(customer, jti, sessionId)
    const now = new Date()
    await store.transaction(async (tx) => {
      if (!(await repos.customer.holdsPasswordHash(tx, customer.id, customer.passwordHash))) {
        throw refused()
      }
      await repos.refreshToken.insert(tx, {
        id: jti,
        customerId: customer.id,
        tokenHash: hashRefresh(refreshToken),
        expiresAt: new Date(now.getTime() + refreshTtlMs),
        createdAt: now,
        sessionId,
        sessionStartedAt: now,
        device: describeDevice(client?.userAgent),
      })
    })
    const accessToken = await mintAccess(customer, sessionId)
    return {
      accessToken,
      refreshToken,
      expiresIn: Math.floor(accessTtlMs / 1000),
    }
  }

  /**
   * Sets the password, takes away every reset link and ends every session, in the caller's transaction; tokens are
   * issued only after it commits, so the revoke cannot reach them.
   */
  async function setPassword(
    tx: Tx,
    customerId: string,
    passwordHash: string,
    mailboxProven: boolean,
  ): Promise<CustomerWithHash> {
    const current = await repos.customer.findById(tx, customerId)
    // Removing a customer deletes their reset links in its transaction, so only a change racing a removal gets here.
    /* c8 ignore next */
    if (current === null) throw new AuthError('unauthorized', 'customer missing')
    // A reset link proves the mailbox as a confirmation link does; the current password does not.
    const confirms = mailboxProven && current.emailVerification === 'pending'
    await repos.customer.update(tx, customerId, {
      passwordHash,
      requiresPasswordReset: false,
      ...(confirms && { emailVerification: 'verified' as const }),
      updatedAt: new Date(),
    })
    if (confirms) await repos.emailVerificationToken.deleteByCustomer(tx, customerId)
    const fresh = (await repos.customer.findById(tx, customerId))!
    await repos.passwordResetToken.deleteByCustomer(tx, customerId)
    await repos.refreshToken.revokeAllForCustomer(tx, customerId)
    await publisher.publish(EVT_CUSTOMER_UPDATED, {
      customerId,
      customer: toCustomerSnapshot(fresh),
    })
    return fresh
  }

  /** Confirms a pending customer's address and takes away their links, in the caller's transaction. */
  async function confirm(tx: Tx, customerId: string): Promise<CustomerWithHash> {
    await repos.customer.update(tx, customerId, {
      emailVerification: 'verified',
      updatedAt: new Date(),
    })
    await repos.emailVerificationToken.deleteByCustomer(tx, customerId)
    const fresh = (await repos.customer.findById(tx, customerId))!
    await publisher.publish(EVT_CUSTOMER_UPDATED, {
      customerId,
      customer: toCustomerSnapshot(fresh),
    })
    return fresh
  }

  /** Read inside the write's transaction, so an admin removed since their token was minted changes no admins. */
  async function checkStillAdmin(tx: Tx, actorId: string): Promise<void> {
    const actor = await repos.customer.findById(tx, actorId)
    if (actor?.roles.includes('admin') !== true) {
      throw new AuthError('forbidden', 'Role required: admin')
    }
  }

  async function existingCustomer(tx: Tx, customerId: string): Promise<CustomerWithHash> {
    const customer = await repos.customer.findById(tx, customerId)
    if (customer === null) throw customerNotFound(customerId)
    return customer
  }

  async function signedIn(
    customer: CustomerWithHash,
    client: ClientInfo | undefined,
  ): Promise<{ customer: Customer; tokens: AuthTokens }> {
    const tokens = await issueTokens(customer, client, invalidCredentials)
    logger.info({ customerId: customer.id }, 'customer login')
    return { customer: stripPassword(customer), tokens }
  }

  /** The row's own check while imported hashes are honoured: native bcrypt, a legacy recipe, or none to run. */
  async function checkOwn(
    customer: CustomerWithHash | null,
    password: string,
    input: LegacyInput,
  ): Promise<{ ok: boolean; work: LegacyWork }> {
    if (customer === null || customer.passwordHash === IMPORTED_NO_PASSWORD) {
      return { ok: false, work: NO_LEGACY_WORK }
    }
    if (isLegacyPasswordHash(customer.passwordHash)) {
      return checkLegacyPassword(customer.passwordHash, input, maxCost)
    }
    const ok = await bcryptCompare(bcryptCandidate(password), customer.passwordHash)
    const units = bcryptUnits(customer.passwordHash)
    return { ok, work: { ...NO_LEGACY_WORK, units, candidateSent: true } }
  }

  /**
   * Spends what the refusal's own check did not, so every refusal while imported hashes are honoured costs the same
   * whatever the row holds: bcrypt to 2^(maxCost - 10) cost-10 units, one phpass and one HMAC. Only the first compare
   * is handed the typed password, cut as every compare's is; padding beyond it compares the published dummy.
   */
  async function padRefusal(work: LegacyWork, password: string, input: LegacyInput): Promise<void> {
    const budget = 2 ** (maxCost - 10)
    let units = work.units
    let candidate = !work.candidateSent
    for (const dummy of DUMMY_HASHES) {
      const cost = bcryptUnits(dummy)
      while (units + cost <= budget) {
        await bcryptCompare(candidate ? bcryptCandidate(password) : DUMMY_PASSWORD, dummy)
        candidate = false
        units += cost
      }
    }
    if (!work.phpass) phpass(DUMMY_PHPASS_SETTING, input.bytes.subarray(0, PHPASS_MAX_BYTES))
    if (!work.hmac) wordpressHmac(input.bytes.subarray(0, LEGACY_PASSWORD_MAX_BYTES))
  }

  /**
   * Another write took the row first. A native hash there is checked as any sign-in is (a concurrent write of the same
   * password passes); anything else is refused without a second check.
   */
  async function afterLostWrite(
    now: CustomerWithHash | null,
    password: string,
    client: ClientInfo | undefined,
  ): Promise<{ customer: Customer; tokens: AuthTokens }> {
    if (hasPassword(now) && (await bcryptCompare(bcryptCandidate(password), now.passwordHash))) {
      return signedIn(now, client)
    }
    throw invalidCredentials()
  }

  /**
   * A right legacy password, or one the old platform vouched for, becomes a native hash of the password as typed. The
   * write takes only where the row still holds the value that was checked, so a reset, a sweep or another import since
   * the read wins over it.
   */
  async function upgrade(
    customer: CustomerWithHash,
    password: string,
    command: 'customer.upgradePassword' | 'customer.oldPlatformSignIn',
    client: ClientInfo | undefined,
  ): Promise<{ customer: Customer; tokens: AuthTokens }> {
    const passwordHash = await bcryptHash(password, PASSWORD_HASH_ROUNDS)
    // The conditional write binds the imported hash it replaces, so a failed statement's error leaves without it.
    const upgraded = await store
      .transaction(async (tx) => {
        const wrote = await repos.customer.replacePasswordHash(tx, customer.id, {
          from: customer.passwordHash,
          passwordHash,
          requiresPasswordReset: false,
        })
        if (!wrote) return null
        audit.note(command, [{ type: 'customer', id: customer.id }])
        const fresh = (await repos.customer.findById(tx, customer.id))!
        await publisher.publish(EVT_CUSTOMER_UPDATED, {
          customerId: customer.id,
          customer: toCustomerSnapshot(fresh),
        })
        return fresh
      })
      .catch((err: unknown) => {
        throw withoutQueryParams(err)
      })
    if (upgraded !== null) return signedIn(upgraded, client)
    return afterLostWrite(
      await store.read((tx) => repos.customer.findById(tx, customer.id)),
      password,
      client,
    )
  }

  /**
   * The old platform vouched for an address with no customer: one is made with the store's hash of the typed password
   * and is held as an imported customer is (no confirmation asked, no welcome mailed). Of two first sign-ins at once one
   * makes the row and the other is checked against it.
   */
  async function createVouched(
    email: string,
    password: string,
    profile: RemoteProfile,
    client: ClientInfo | undefined,
  ): Promise<{ customer: Customer; tokens: AuthTokens }> {
    const passwordHash = await bcryptHash(password, PASSWORD_HASH_ROUNDS)
    const id = uuidv7()
    let created: CustomerWithHash | null
    try {
      created = await store.transaction(async (tx) => {
        if ((await repos.customer.findByEmail(tx, email)) !== null) return null
        audit.note('customer.oldPlatformSignIn', [{ type: 'customer', id }])
        const now = new Date()
        await repos.customer.insert(tx, {
          id,
          email,
          passwordHash,
          ...profile,
          createdAt: now,
          updatedAt: now,
        })
        const inserted = (await repos.customer.findById(tx, id))!
        await publisher.publish(EVT_CUSTOMER_CREATED, {
          customerId: id,
          email,
          customer: toCustomerSnapshot(inserted),
          origin: 'import',
        })
        return inserted
      })
    } catch (err) {
      // On Postgres the other sign-in's row can commit between the read and the insert, which then fails on the unique
      // email; with no row at the address the failure was something else.
      const winner = await store.read((tx) => repos.customer.findByEmail(tx, email))
      if (winner === null) throw withoutQueryParams(err)
      return afterLostWrite(winner, password, client)
    }
    if (created !== null) return signedIn(created, client)
    return afterLostWrite(
      await store.read((tx) => repos.customer.findByEmail(tx, email)),
      password,
      client,
    )
  }

  return {
    verification,

    async register(input, client) {
      audit.note('customer.register')
      checkRegisterInput(input)
      const email = input.email.toLowerCase()
      const existing = await store.read((tx) => repos.customer.findByEmail(tx, email))
      if (existing) throw accountExists()
      const id = uuidv7()
      const passwordHash = await bcryptHash(input.password, PASSWORD_HASH_ROUNDS)
      const now = new Date()
      const customer = await store.transaction(async (tx) => {
        audit.note('customer.register', [{ type: 'customer', id }])
        await repos.customer.insert(tx, {
          id,
          email,
          passwordHash,
          ...(input.firstName !== undefined && { firstName: input.firstName }),
          ...(input.lastName !== undefined && { lastName: input.lastName }),
          ...(input.phone !== undefined && { phone: input.phone }),
          createdAt: now,
          updatedAt: now,
        })
        const inserted = await repos.customer.findById(tx, id)
        /* c8 ignore next -- defensive: customer was inserted in this transaction */
        if (!inserted) throw new Error('customer disappeared after insert')
        await publisher.publish(EVT_CUSTOMER_CREATED, {
          customerId: id,
          email,
          customer: toCustomerSnapshot(inserted),
        })
        return inserted
      })
      // An Add as admin of the address since the commit leaves it an account this password does not open.
      const tokens = await issueTokens(customer, client, accountExists)
      logger.info({ customerId: id }, 'customer registered')
      return { customer: stripPassword(customer), tokens }
    },

    async signUp(input) {
      audit.note('customer.register')
      checkRegisterInput(input)
      const email = input.email.toLowerCase()
      // Before the lookup and on every path, so the answer's time does not say whether the address has an account.
      const passwordHash = await bcryptHash(input.password, PASSWORD_HASH_ROUNDS)
      const profile = {
        firstName: input.firstName ?? '',
        lastName: input.lastName ?? '',
        phone: input.phone ?? '',
      }
      await store.transaction(async (tx) => {
        const existing = await repos.customer.findByEmail(tx, email)
        if (existing === null) {
          const id = uuidv7()
          audit.note('customer.register', [{ type: 'customer', id }])
          const now = new Date()
          await repos.customer.insert(tx, {
            id,
            email,
            passwordHash,
            ...profile,
            emailVerification: 'pending',
            createdAt: now,
            updatedAt: now,
          })
          const inserted = (await repos.customer.findById(tx, id))!
          await publisher.publish(EVT_CUSTOMER_CREATED, {
            customerId: id,
            email,
            customer: toCustomerSnapshot(inserted),
            verification: 'pending',
          })
          await publisher.publish(EVT_CUSTOMER_VERIFICATION_REQUESTED, {
            customerId: id,
            reissue: 'if-stale',
          })
          return
        }
        audit.note('customer.register', [{ type: 'customer', id: existing.id }])
        // A confirmed, never-asked or imported account is never written: its owner is told instead. So is a pending
        // admin, whose password comes only from a link mailed to them or from the operator.
        if (existing.emailVerification !== 'pending' || existing.roles.includes('admin')) {
          await publisher.publish(EVT_CUSTOMER_REGISTERED_AGAIN, { customerId: existing.id })
          return
        }
        // Nobody has proved this mailbox yet, so whoever follows the link holds the password typed last.
        await repos.customer.update(tx, existing.id, {
          passwordHash,
          ...profile,
          updatedAt: new Date(),
        })
        const fresh = (await repos.customer.findById(tx, existing.id))!
        await publisher.publish(EVT_CUSTOMER_UPDATED, {
          customerId: existing.id,
          customer: toCustomerSnapshot(fresh),
        })
        await publisher.publish(EVT_CUSTOMER_VERIFICATION_REQUESTED, {
          customerId: existing.id,
          reissue: 'if-stale',
        })
      })
    },

    async verifyEmail(token, client) {
      const tokenHash = hashResetToken(token)
      const live = await store.read((tx) =>
        repos.emailVerificationToken.findLive(tx, tokenHash, new Date()),
      )
      if (live === null) throw verifyLinkInvalid()
      const customer = await store.transaction(async (tx) => {
        // The conditional delete is the one use: of two presses that both read the row, only one deletes it.
        const customerId = await repos.emailVerificationToken.consume(tx, tokenHash, new Date())
        if (customerId === null) throw verifyLinkInvalid()
        audit.note('customer.verifyEmail', [{ type: 'customer', id: customerId }])
        return confirm(tx, customerId)
      })
      const tokens = await issueTokens(customer, client, verifyLinkInvalid)
      logger.info({ customerId: customer.id }, 'customer email verified')
      return { customer: stripPassword(customer), tokens }
    },

    async resendVerification(email) {
      const customer = await store.read((tx) => repos.customer.findByEmail(tx, email.toLowerCase()))
      if (customer?.emailVerification !== 'pending') return
      await store.transaction(async () => {
        audit.note('customer.resendVerification', [{ type: 'customer', id: customer.id }])
        await publisher.publish(EVT_CUSTOMER_VERIFICATION_REQUESTED, {
          customerId: customer.id,
          reissue: 'if-stale',
        })
      })
    },

    async sendVerification(customerId) {
      await store.transaction(async (tx) => {
        if ((await existingCustomer(tx, customerId)).emailVerification !== 'pending') {
          throw new HttpError(409, 'This customer has no email waiting to be confirmed.', {
            code: 'customers.not_pending',
          })
        }
        audit.note('customer.sendVerification', [{ type: 'customer', id: customerId }])
        await publisher.publish(EVT_CUSTOMER_VERIFICATION_REQUESTED, {
          customerId,
          reissue: 'always',
        })
      })
    },

    async markVerified(customerId) {
      const customer = await store.transaction(async (tx) => {
        const current = await existingCustomer(tx, customerId)
        // Anything but a pending account is answered as it is: a second press changes nothing.
        if (current.emailVerification !== 'pending') return current
        audit.note('customer.markVerified', [{ type: 'customer', id: customerId }])
        return confirm(tx, customerId)
      })
      return stripPassword(customer)
    },

    async login(email, password, client) {
      const customer = await store.read((tx) => repos.customer.findByEmail(tx, email.toLowerCase()))
      // After the check and with the same refusal, so an unconfirmed account reads as a wrong password.
      const unconfirmed = verification === 'required' && customer?.emailVerification === 'pending'
      if (!legacyWindowOpen(legacyUntil, new Date())) {
        // One compare on every path, so the answer's time does not say whether the address has a password.
        const real = hasPassword(customer)
        const ok = await bcryptCompare(
          bcryptCandidate(password),
          real ? customer.passwordHash : DUMMY_PASSWORD_HASH,
        )
        if (!real || !ok || unconfirmed) throw invalidCredentials()
        return signedIn(customer, client)
      }
      const input = legacyInput(password)
      const own = await checkOwn(customer, password, input)
      // Only an address with no password here is asked about: a saved one, native or imported, is never sent anywhere.
      const answer =
        remote !== undefined &&
        (customer === null || customer.passwordHash === IMPORTED_NO_PASSWORD)
          ? await remote.check(email.toLowerCase(), password)
          : undefined
      if (answer?.status === 'ok') {
        return customer === null
          ? createVouched(email.toLowerCase(), password, answer.profile, client)
          : upgrade(customer, password, 'customer.oldPlatformSignIn', client)
      }
      if (customer === null || !own.ok || unconfirmed) {
        await padRefusal(own.work, password, input)
        // A refusal that sent nothing waits as long as a recent check took, so its time does not say why it was refused.
        if (remote !== undefined && (answer === undefined || answer.status === 'skipped')) {
          await sleep(remote.decoyMs())
        }
        throw invalidCredentials()
      }
      if (isLegacyPasswordHash(customer.passwordHash)) {
        return upgrade(customer, password, 'customer.upgradePassword', client)
      }
      return signedIn(customer, client)
    },

    async refresh(refreshToken) {
      let verified
      try {
        verified = await jwtVerify(refreshToken, secretKey, { issuer })
      } catch {
        throw new AuthError('token_invalid', 'refresh token invalid')
      }
      const payload = verified.payload as CustomerJwtPayload
      if (payload.type !== 'refresh' || !payload.jti || !payload.sub) {
        throw new AuthError('token_invalid', 'not a refresh token')
      }
      const jti = payload.jti
      const customerId = payload.sub
      const record = await store.read((tx) => repos.refreshToken.findById(tx, jti))
      if (!record) {
        // Every token is inserted before it is returned, so a signed one with no row was rotated and purged: a replay.
        await store.transaction((tx) => repos.refreshToken.revokeAllForCustomer(tx, customerId))
        throw new AuthError('token_invalid', 'refresh token unknown; sessions revoked')
      }
      if (record.revokedAt) {
        // Revoked by logout or by a sign-out of every session: refused, and nothing more.
        if (record.replacedByJti === null) {
          throw new AuthError('token_invalid', 'refresh token revoked')
        }
        // Rotated: two tabs presenting one cookie together get a pair each; later, it is a stolen token replayed.
        if (Date.now() - Date.parse(record.revokedAt) > REFRESH_REUSE_WINDOW_MS) {
          await store.transaction((tx) => repos.refreshToken.revokeAllForCustomer(tx, customerId))
          throw new AuthError('token_invalid', 'refresh token reused; sessions revoked')
        }
      }
      if (record.tokenHash !== hashRefresh(refreshToken)) {
        // A mismatch means replay with an older token — revoke chain.
        await store.transaction((tx) => repos.refreshToken.revokeAllForCustomer(tx, customerId))
        throw new AuthError('token_invalid', 'refresh token mismatch; revoking chain')
      }
      const customer = await store.read((tx) => repos.customer.findById(tx, customerId))
      if (!customer) throw new AuthError('token_invalid', 'customer missing')
      const nextJti = uuidv7()
      const nextRefresh = await mintRefresh(customer, nextJti, record.sessionId)
      const rotated = await store.transaction((tx) =>
        repos.refreshToken.rotate(tx, jti, {
          id: nextJti,
          customerId: customer.id,
          tokenHash: hashRefresh(nextRefresh),
          expiresAt: new Date(Date.now() + refreshTtlMs),
          createdAt: new Date(),
        }),
      )
      // A sign-out committed after the read above. Losing to one is not theft, so nothing else is revoked.
      if (!rotated) throw new AuthError('token_invalid', 'refresh token revoked')
      const accessToken = await mintAccess(customer, record.sessionId)
      return {
        accessToken,
        refreshToken: nextRefresh,
        expiresIn: Math.floor(accessTtlMs / 1000),
      }
    },

    async logout(refreshToken) {
      let payload: CustomerJwtPayload
      try {
        const verified = await jwtVerify(refreshToken, secretKey, { issuer })
        payload = verified.payload as CustomerJwtPayload
      } catch {
        return // already invalid
      }
      const { jti, sub, sid } = payload
      if (payload.type !== 'refresh' || !jti || !sub) return
      await store.transaction(async (tx) => {
        // A token whose row was purged still names its session.
        const session = (await repos.refreshToken.findById(tx, jti))?.sessionId ?? sid
        if (session !== undefined) await repos.refreshToken.revokeSession(tx, sub, session)
      })
    },

    async listSessions(customerId, currentSessionId) {
      const rows = await store.read((tx) => repos.refreshToken.listLive(tx, customerId, new Date()))
      const sessions = new Map<string, CustomerSession>()
      for (const row of rows) {
        const seen = sessions.get(row.sessionId)
        if (seen === undefined) {
          sessions.set(row.sessionId, {
            id: row.sessionId,
            device: row.device,
            signedInAt: row.sessionStartedAt,
            lastActiveAt: row.createdAt,
            current: row.sessionId === currentSessionId,
          })
        } else if (Date.parse(row.createdAt) > Date.parse(seen.lastActiveAt)) {
          seen.lastActiveAt = row.createdAt
        }
      }
      return [...sessions.values()].sort(
        (a, b) => Date.parse(b.lastActiveAt) - Date.parse(a.lastActiveAt),
      )
    },

    async endSession(customerId, sessionId) {
      return store.transaction(async (tx) => {
        const ended = await repos.refreshToken.revokeSession(tx, customerId, sessionId)
        // Noted only once a session ended, so an unknown or another customer's id records no applied entry.
        if (ended) audit.note('customer.endSession', [{ type: 'customer', id: customerId }])
        return ended
      })
    },

    async endAllSessions(customerId) {
      await store.transaction(async (tx) => {
        // A repeat, with no device left signed in, records nothing.
        if ((await repos.refreshToken.listLive(tx, customerId, new Date())).length > 0) {
          audit.note('customer.endAllSessions', [{ type: 'customer', id: customerId }])
        }
        await repos.refreshToken.revokeAllForCustomer(tx, customerId)
      })
    },

    async verifyAccessToken(token) {
      try {
        const verified = await jwtVerify(token, secretKey, { issuer })
        const payload = verified.payload as CustomerJwtPayload
        if (payload.type !== 'access') throw new AuthError('token_invalid', 'not an access token')
        return payload
      } catch (err) {
        if (err instanceof AuthError) throw err
        throw new AuthError('token_invalid', 'access token invalid', { cause: err })
      }
    },

    async importCustomer(input) {
      if (!input.email.includes('@')) throw new ValidationError('invalid email')
      const email = input.email.toLowerCase()
      const customer = await store.transaction(async (tx) => {
        const existing = await repos.customer.findByEmail(tx, email)
        if (existing) return existing
        const id = uuidv7()
        audit.note('customer.import', [{ type: 'customer', id }])
        const now = new Date()
        await repos.customer.insert(tx, {
          id,
          email,
          passwordHash: IMPORTED_NO_PASSWORD,
          requiresPasswordReset: true,
          ...(input.firstName !== undefined && { firstName: input.firstName }),
          ...(input.lastName !== undefined && { lastName: input.lastName }),
          ...(input.phone !== undefined && { phone: input.phone }),
          ...(input.addresses !== undefined && { addresses: input.addresses }),
          ...(input.metadata !== undefined && { metadata: input.metadata }),
          roles: ['customer'],
          createdAt: now,
          updatedAt: now,
        })
        const inserted = await repos.customer.findById(tx, id)
        /* c8 ignore next -- defensive: customer was inserted above */
        if (!inserted) throw new Error('customer disappeared after insert')
        await publisher.publish(EVT_CUSTOMER_CREATED, {
          customerId: id,
          email,
          customer: toCustomerSnapshot(inserted),
          origin: 'import',
        })
        logger.info({ customerId: id }, 'customer imported')
        return inserted
      })
      return stripPassword(customer)
    },

    async importLegacyPassword(input) {
      const accepted = acceptLegacyHash(input.recipe, input.hash, maxCost)
      if (!accepted.ok) return 'unsupported'
      const email = input.email.toLowerCase()
      // A password set on Nymbal, a pending sign-up's included, is never replaced from a file.
      const holder = (customer: CustomerWithHash | null) =>
        customer === null
          ? ('unmatched' as const)
          : customer.passwordHash === IMPORTED_NO_PASSWORD ||
              isLegacyPasswordHash(customer.passwordHash)
            ? customer
            : ('has-password' as const)
      if (input.dryRun === true) {
        const found = holder(await store.read((tx) => repos.customer.findByEmail(tx, email)))
        return typeof found === 'string' ? found : 'stored'
      }
      return store.transaction(async (tx) => {
        const found = holder(await repos.customer.findByEmail(tx, email))
        if (typeof found === 'string') return found
        const wrote = await repos.customer.replacePasswordHash(tx, found.id, {
          from: found.passwordHash,
          passwordHash: accepted.stored,
          requiresPasswordReset: true,
        })
        // Only on Postgres can a write since the read take the row (SQLite holds it for the transaction); the line then
        // stores nothing, as for a password set since.
        if (!wrote) return 'has-password'
        audit.note('customer.importLegacyPassword', [{ type: 'customer', id: found.id }])
        const fresh = (await repos.customer.findById(tx, found.id))!
        await publisher.publish(EVT_CUSTOMER_UPDATED, {
          customerId: found.id,
          customer: toCustomerSnapshot(fresh),
        })
        return 'stored'
      })
    },

    async requestPasswordReset(email) {
      const customer = await store.read((tx) => repos.customer.findByEmail(tx, email.toLowerCase()))
      if (customer === null) return
      await store.transaction(async () => {
        audit.note('customer.requestPasswordReset', [{ type: 'customer', id: customer.id }])
        await publisher.publish(EVT_CUSTOMER_PASSWORD_RESET_REQUESTED, { customerId: customer.id })
      })
    },

    async resetPassword(token, password, client) {
      const tokenHash = hashResetToken(token)
      const live = await store.read((tx) =>
        repos.passwordResetToken.findLive(tx, tokenHash, new Date()),
      )
      if (live === null) throw resetLinkInvalid()
      // Before the link is consumed, so a typo does not burn it.
      checkPasswordLength(password)
      const passwordHash = await bcryptHash(password, PASSWORD_HASH_ROUNDS)
      const customer = await store.transaction(async (tx) => {
        // The conditional delete is the one use: of two resets that both read the row, only one deletes it.
        const customerId = await repos.passwordResetToken.consume(tx, tokenHash, new Date())
        if (customerId === null) throw resetLinkInvalid()
        audit.note('customer.resetPassword', [{ type: 'customer', id: customerId }])
        return setPassword(tx, customerId, passwordHash, true)
      })
      const tokens = await issueTokens(customer, client, resetLinkInvalid)
      logger.info({ customerId: customer.id }, 'customer password reset')
      return { customer: stripPassword(customer), tokens }
    },

    async changePassword(customerId, currentPassword, newPassword, client) {
      checkPasswordLength(newPassword)
      const current = await store.read((tx) => repos.customer.findById(tx, customerId))
      if (current === null || !(await bcryptCompare(currentPassword, current.passwordHash))) {
        throw currentPasswordInvalid()
      }
      const passwordHash = await bcryptHash(newPassword, PASSWORD_HASH_ROUNDS)
      const customer = await store.transaction(async (tx) => {
        // Only over the hash that was checked: a write since (an Add as admin) wins over a password it replaced.
        if (!(await repos.customer.holdsPasswordHash(tx, customerId, current.passwordHash))) {
          throw currentPasswordInvalid()
        }
        audit.note('customer.changePassword', [{ type: 'customer', id: customerId }])
        return setPassword(tx, customerId, passwordHash, false)
      })
      const tokens = await issueTokens(customer, client, currentPasswordInvalid)
      logger.info({ customerId }, 'customer password changed')
      return { customer: stripPassword(customer), tokens }
    },

    async listAdmins() {
      const rows = await store.read((tx) => repos.customer.listAdmins(tx))
      return rows.map(stripPassword)
    },

    async addAdmin(email, opts = {}) {
      const parsed = ADMIN_EMAIL.safeParse(email)
      if (!parsed.success) throw new ValidationError(parsed.error.issues[0]!.message)
      const address = parsed.data.toLowerCase()
      const { actorId, password } = opts
      if (password !== undefined) checkPasswordLength(password)
      // Outside the transaction, which on SQLite holds every other write while it is open.
      const passwordHash = await bcryptHash(
        password ?? randomBytes(32).toString('base64url'),
        PASSWORD_HASH_ROUNDS,
      )
      const customer = await store.transaction(async (tx) => {
        if (actorId !== undefined) await checkStillAdmin(tx, actorId)
        const existing = await repos.customer.findByEmail(tx, address)
        // Adding again would replace a colleague's password; the operator's password is the way back into a store.
        if (existing?.roles.includes('admin') === true && password === undefined) {
          throw new HttpError(409, 'This address is already an admin.', {
            code: 'admins.already_admin',
          })
        }
        const id = existing?.id ?? uuidv7()
        audit.note('admin.add', [{ type: 'customer', id }])
        if (existing === null) {
          const now = new Date()
          // Unconfirmed until a link it was mailed is used, so no welcome is mailed for it.
          await repos.customer.insert(tx, {
            id,
            email: address,
            passwordHash,
            roles: ['admin'],
            emailVerification: 'pending',
            createdAt: now,
            updatedAt: now,
          })
          const inserted = (await repos.customer.findById(tx, id))!
          await publisher.publish(EVT_CUSTOMER_CREATED, {
            customerId: id,
            email: address,
            customer: toCustomerSnapshot(inserted),
            verification: 'pending',
          })
        } else if (!existing.roles.includes('admin')) {
          await repos.customer.update(tx, id, {
            roles: [...existing.roles, 'admin'],
            updatedAt: new Date(),
          })
        }
        // The operator vouches for the address they give a password to; a mailed link proves it when it is used.
        const fresh = await setPassword(tx, id, passwordHash, password !== undefined)
        if (password === undefined) {
          await publisher.publish(EVT_CUSTOMER_PASSWORD_RESET_REQUESTED, { customerId: id })
        }
        return fresh
      })
      logger.info({ customerId: customer.id }, 'admin added')
      return stripPassword(customer)
    },

    async removeAdmin(actorId, customerId) {
      const customer = await store.transaction(async (tx) => {
        await checkStillAdmin(tx, actorId)
        // Whoever removes stays an admin, so the store always keeps one.
        if (customerId === actorId) {
          throw new HttpError(409, 'You cannot remove yourself as an admin.', {
            code: 'admins.cannot_remove_self',
          })
        }
        const target = await repos.customer.findById(tx, customerId)
        if (target === null || !target.roles.includes('admin')) {
          throw new HttpError(404, `No admin with the id ${customerId}.`, {
            code: 'admins.not_found',
          })
        }
        audit.note('admin.remove', [{ type: 'customer', id: customerId }])
        const left = target.roles.filter((role) => role !== 'admin')
        await repos.customer.update(tx, customerId, {
          roles: left.length > 0 ? left : ['customer'],
          updatedAt: new Date(),
        })
        await repos.refreshToken.revokeAllForCustomer(tx, customerId)
        const fresh = (await repos.customer.findById(tx, customerId))!
        await publisher.publish(EVT_CUSTOMER_UPDATED, {
          customerId,
          customer: toCustomerSnapshot(fresh),
        })
        return fresh
      })
      logger.info({ customerId }, 'admin removed')
      return stripPassword(customer)
    },
  }
}
