import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { settlesWithin } from '../../src/tests/settles-within.js'
import { timersDuring } from '../../src/tests/timers.js'
import { createKernel } from '../support/kernel.js'
import {
  delivered,
  forgot,
  SAME_ANSWER,
  settled,
  type Answer,
  type PasswordStore,
} from '../support/password-reset.js'
import {
  confirmed,
  newAddress,
  newPassword,
  openVerificationStore,
  register,
  REISSUE_MS,
  resend,
  RESEND_ANSWER,
  seeded,
  SENT,
  setLinkCreatedAt,
  signedUp,
} from '../support/verification.js'

// Forgot, resend and register under `required` on SQLite, over HTTP: how long a route takes does not depend on the
// address, because no answer waits on a mail. Each class of address is asked while every send is held at the adapter,
// so an answer that includes its send never comes, and the timers set until the answer show any shorter wait. That a sign-up hashes once whatever the address
// is counted in auth-service.sign-up-timing.test.ts.

/** Spent only by a request that waits on the held send. */
const ANSWER_BOUND_MS = 20_000

let s: PasswordStore

beforeAll(async () => {
  s = await openVerificationStore((opts) => createKernel({ dialect: 'sqlite', ...opts }), {
    verification: 'required',
  })
}, 60_000)

afterEach(async () => {
  s.mail.hold.release()
  await settled(s)
})

afterAll(async () => {
  await s?.close()
})

interface Asked {
  status: number | 'waited on its mail'
  body?: Answer['body']
  /** Mails sent to the address before the answer, and once the sends were let go. */
  mails: [atAnswer: number, afterRelease: number]
  /** The delays under the bound that a timer was set for before the answer: a wait some classes might not have. */
  waits: number[]
}

/** One request for `email` with every send held, then the sends let go. */
async function askedWhileHeld(
  request: (email: string) => Promise<Answer>,
  email: string,
): Promise<Asked> {
  const mailsTo = () => s.mail.sent.filter((m) => m.to === email).length
  const before = mailsTo()
  s.mail.hold.hold()
  let pending!: Promise<Answer>
  const { result: settlement, delays } = await timersDuring(() => {
    pending = request(email)
    return settlesWithin(pending, ANSWER_BOUND_MS)
  })
  const atAnswer = mailsTo() - before
  s.mail.hold.release()
  const answer = await pending
  await settled(s)
  return {
    ...(settlement === 'pending'
      ? { status: 'waited on its mail' as const }
      : { status: answer.status, body: answer.body }),
    mails: [atAnswer, mailsTo() - before],
    waits: delays.filter((ms) => ms < ANSWER_BOUND_MS),
  }
}

async function pendingWithOldLink(tag: string): Promise<string> {
  const who = await signedUp(s, tag)
  await setLinkCreatedAt(s, who.customerId, new Date(Date.now() - REISSUE_MS))
  return who.email
}

describe('AC-7: the answer time of forgot, resend and register does not tell an address’s account', () => {
  // Defect: a known address's answer includes its send.
  it('AC-7: forgot: with every send held, an unknown address, a known one and one with a live link each get 202 with the one body, and only the known one is mailed, after its answer', async () => {
    const known = await seeded(s, 'ac7-known')
    const linked = await seeded(s, 'ac7-linked')
    expect((await forgot(s, linked.email)).status).toBe(202)
    await delivered(s)
    const ask = (email: string) => askedWhileHeld((to) => forgot(s, to), email)

    const got = {
      unknown: await ask(newAddress('ac7-nobody')),
      known: await ask(known.email),
      linked: await ask(linked.email),
    }

    const answer = { status: 202, body: SAME_ANSWER, waits: [] }
    expect(got).toEqual({
      unknown: { ...answer, mails: [0, 0] },
      known: { ...answer, mails: [0, 1] },
      linked: { ...answer, mails: [0, 0] },
    })
  }, 90_000)

  // Defect: the resend for a pending address answers after its verification mail is sent.
  it('AC-7: resend: with every send held, an unknown address, a confirmed one and a pending one whose link is 15 minutes old each get 202 with the one body, and only the pending one is mailed, after its answer', async () => {
    const sure = await confirmed(s, 'ac7-confirmed')
    const pending = await pendingWithOldLink('ac7-pending')
    const ask = (email: string) => askedWhileHeld((to) => resend(s, to), email)

    const got = {
      unknown: await ask(newAddress('ac7-nobody')),
      confirmed: await ask(sure.email),
      pending: await ask(pending),
    }

    const answer = { status: 202, body: RESEND_ANSWER, waits: [] }
    expect(got).toEqual({
      unknown: { ...answer, mails: [0, 0] },
      confirmed: { ...answer, mails: [0, 0] },
      pending: { ...answer, mails: [0, 1] },
    })
  }, 90_000)

  // Defect: one class's mail is awaited and another's is not (a new address's link deferred, the account-exists
  // notice still sent before the answer), so the time tells a taken address.
  it('AC-7: register under required: with every send held, a new address, a pending one (link 15 minutes old) and a confirmed one each get 202 with the one body, and each is mailed once, after its answer', async () => {
    const pending = await pendingWithOldLink('ac7-reg-pending')
    const sure = await confirmed(s, 'ac7-reg-confirmed')
    const ask = (email: string) =>
      askedWhileHeld((to) => register(s, { email: to, password: newPassword('ac7') }), email)

    const got = {
      new: await ask(newAddress('ac7-new')),
      pending: await ask(pending),
      confirmed: await ask(sure.email),
    }

    const each = { status: 202, body: SENT, mails: [0, 1], waits: [] }
    expect(got).toEqual({ new: each, pending: each, confirmed: each })
  }, 90_000)
})
