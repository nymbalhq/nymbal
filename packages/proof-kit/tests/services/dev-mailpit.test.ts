import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createMailSink } from '@nymbalhq/proof-kit/mail'
import { cliEnv, startDev, type DevRun } from '../../../../tests/support/doctor'
import { workspace } from '../../../../tests/support/project'
import { storeConfig, storeProject, type StoreProject } from '../../../../tests/support/start'
import { storefrontClient } from '../fixtures/storefront-client'

// AC-7: `nymbal dev --api-only --mailpit` on the built CLI with a Mailpit already at the ports it is given: a sign-up
// waits for its mailed link, the mail is in the Mailpit the summary names, and the link signs the account in.
// The file refuses to load without NYMBAL_TEST_MAILPIT_URL, so a missing Mailpit fails the project.

const URL_VAR = 'NYMBAL_TEST_MAILPIT_URL'
const mailpitUrl = process.env[URL_VAR]
if (mailpitUrl === undefined || mailpitUrl.trim() === '') {
  throw new Error(`${URL_VAR} is not set: the proof-kit-services project needs Mailpit`)
}
const uiPort = new URL(mailpitUrl).port
const smtpPort = (process.env['NYMBAL_TEST_MAILPIT_SMTP'] ?? 'localhost:11025').split(':').at(-1)!

const STORE_URL = 'http://localhost:4999'
const FROM = 'orders@dev-mailpit.test'

let project: StoreProject
let run: DevRun

beforeAll(async () => {
  const base = storeConfig()
  project = storeProject(
    {
      ...base,
      store: { ...(base['store'] as object), url: STORE_URL },
      commerce: {
        ...(base['commerce'] as object),
        email: { provider: 'native', config: { from: FROM } },
      },
    },
    workspace('@nymbalhq/email-smtp'),
  )
  run = await startDev(['--no-seed', '--mailpit'], {
    cwd: project.dir,
    env: cliEnv({
      NYMBAL_SQLITE_PATH: join(project.dir, 'nymbal.db'),
      NYMBAL_MAILPIT_SMTP_PORT: smtpPort,
      NYMBAL_MAILPIT_UI_PORT: uiPort,
    }),
  })
}, 90_000)

afterAll(async () => {
  await run?.stop()
  project?.remove()
})

describe('AC-7: nymbal dev --mailpit', () => {
  it('AC-7: a sign-up answers 202, its one mail is in the Mailpit the summary names, and the token of its link, which is under store.url, signs that account in', async () => {
    const email = `dev-${randomUUID()}@proof-kit.test`
    const client = storefrontClient(run.base)
    const signUp = await client.call<{ verification: string }>('POST', '/api/auth/register', {
      email,
      password: 'password123',
    })
    expect(signUp.status, run.output()).toBe(202)
    expect(signUp.body.data?.verification).toBe('sent')

    const summaryUrl = /^ {2}mail +(\S+)$/m.exec(run.output())?.[1]
    expect(summaryUrl, run.output()).toBe(`http://localhost:${uiPort}`)
    const mails = await createMailSink({ apiUrl: summaryUrl! }).waitFor({ to: email })
    expect(mails.map((mail) => mail.from)).toEqual([FROM])

    const link = new URL(/https?:\/\/\S+#token=[\w-]+/.exec(mails[0]!.text)![0])
    expect(link.origin).toBe(STORE_URL)
    const token = new URLSearchParams(link.hash.slice(1)).get('token')
    const confirmed = await client.call<{ customer: { email: string } }>(
      'POST',
      '/api/auth/verify-email',
      { token },
    )
    expect(confirmed.status, run.output()).toBe(200)
    expect(confirmed.body.data?.customer.email).toBe(email)
  }, 60_000)
})
