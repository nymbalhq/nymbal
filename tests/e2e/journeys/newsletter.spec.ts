import { randomUUID } from 'node:crypto'
import type { APIRequestContext, Page, TestInfo } from '@playwright/test'
import { linkTo, mailbox } from '../support/alerts'
import { isCustomProject, storeCapabilities } from '../support/capabilities'
import { adminToken } from '../support/checkout'
import { API_URL } from '../support/csrf'
import { expect, test } from '../support/fixtures'

// The home page's newsletter form on both templates. Each journey reads GET /api/capabilities and asserts the branch it
// reports (@capabilities): on the store that mails, the form, the mail's two links and the merchant's list; on the
// store whose mail only logs, a home page with no newsletter section.

const SUBSCRIBE = '/api/newsletter/subscribe'
const NOTICE =
  'Check your inbox to confirm. Nothing arrived? Check the address and subscribe again.'

const address = (role: string): string => `newsletter-${role}-${randomUUID()}@nymbal.dev`

/** Whether the store mails: the custom store does, the native one does not. */
async function mails(request: APIRequestContext, testInfo: TestInfo): Promise<boolean> {
  const { delivers } = (await storeCapabilities(request)).email
  expect(delivers).toBe(isCustomProject(testInfo.project.name))
  return delivers
}

/** The home page, once its scripts have run. */
async function openHome(page: Page): Promise<void> {
  await page.goto('/')
  await page.waitForLoadState('networkidle')
}

async function expectNoSection(page: Page): Promise<void> {
  await openHome(page)
  await expect(page.getByText('Featured Products')).toBeVisible()
  await expect(page.getByTestId(/^newsletter-/)).toHaveCount(0)
}

/** How often the merchant's list holds an address. */
async function timesListed(
  request: APIRequestContext,
  token: string,
  email: string,
): Promise<number> {
  const res = await request.get(`${API_URL}/api/admin/newsletter`, {
    headers: { authorization: `Bearer ${token}` },
  })
  expect(res.status(), await res.text()).toBe(200)
  const { data } = (await res.json()) as { data: { subscribers: Array<{ email: string }> } }
  return data.subscribers.filter((r) => r.email === email).length
}

/** The subscribes the page sends from now on. */
function subscribesFrom(page: Page): string[] {
  const sent: string[] = []
  page.on('request', (req) => {
    if (req.method() === 'POST' && new URL(req.url()).pathname === SUBSCRIBE) sent.push(req.url())
  })
  return sent
}

test.describe('the newsletter form', () => {
  test('AC-7: an address typed in the home page’s form is in the admin’s list only once its confirm link’s button is pressed, and until its unsubscribe link’s button is; where the store does not mail, the home page has no newsletter section @capabilities', async ({
    page,
    request,
  }, testInfo) => {
    test.setTimeout(90_000)
    if (!(await mails(request, testInfo))) return expectNoSection(page)

    const token = await adminToken(request)
    const email = address('journey')
    await openHome(page)
    await expect(page.getByTestId('newsletter-signup')).toContainText(
      "We'll email you a link to confirm. You can unsubscribe at any time.",
    )
    await page.getByTestId('newsletter-email').fill(email)
    await page.getByTestId('newsletter-submit').click()
    await expect(page.getByTestId('newsletter-notice')).toHaveText(NOTICE)

    const [mail] = await (await mailbox()).waitFor(email, 1)
    const steps = [
      { link: 'confirm', done: 'newsletter-confirmed', listed: [0, 1] },
      { link: 'unsubscribe', done: 'newsletter-unsubscribed', listed: [1, 0] },
    ]
    for (const { link, done, listed } of steps) {
      const href = linkTo(mail!, `/newsletter/${link}`)
      expect(href.origin).toBe(new URL(page.url()).origin)
      await page.goto(href.href)
      await page.waitForLoadState('networkidle')
      const opened = await timesListed(request, token, email)
      await page.getByTestId(`newsletter-${link}-submit`).click({ timeout: 10_000 })
      await expect(page.getByTestId(done)).toBeVisible()
      expect(
        [opened, await timesListed(request, token, email)],
        `${link}: opened, pressed`,
      ).toEqual(listed)
    }
    await expect(page.getByTestId('newsletter-unsubscribed')).toContainText(
      "You're off the list. If a newsletter still reaches you, use the unsubscribe link in it.",
    )
  })

  test('AC-8: a double-click on the newsletter form’s button sends one subscribe @capabilities', async ({
    page,
    request,
  }, testInfo) => {
    if (!(await mails(request, testInfo))) return expectNoSection(page)

    // The first subscribe is held until the second click has landed.
    let release = (): void => undefined
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    await page.route(`**${SUBSCRIBE}`, async (route) => {
      await held
      await route.continue()
    })
    const sent = subscribesFrom(page)
    await openHome(page)
    await page.getByTestId('newsletter-email').fill(address('double'))
    await page.getByTestId('newsletter-submit').dblclick()
    await expect.poll(() => sent.length, { message: 'the first click subscribes' }).toBe(1)
    release()

    await expect(page.getByTestId('newsletter-notice')).toHaveText(NOTICE)
    await page.waitForLoadState('networkidle')
    expect(sent).toHaveLength(1)
  })

  test('AC-8: a refused subscribe, and one that fails on the way, each show an error and no thanks, and keep what was typed @capabilities', async ({
    page,
    request,
  }, testInfo) => {
    if (!(await mails(request, testInfo))) return expectNoSection(page)

    const refusal = {
      error: { code: 'newsletter.unavailable', message: 'This store does not send newsletters' },
    }
    for (const failure of ['refused', 'failed'] as const) {
      await page.unrouteAll()
      await page.route(`**${SUBSCRIBE}`, (route) =>
        failure === 'refused'
          ? route.fulfill({ status: 409, json: refusal })
          : route.abort('connectionreset'),
      )
      const sent = subscribesFrom(page)
      const typed = address(failure)
      await openHome(page)
      await page.getByTestId('newsletter-email').fill(typed)
      await page.getByTestId('newsletter-submit').click()

      const error = page.getByTestId('newsletter-error')
      await expect(error, failure).toBeVisible()
      await expect(error, failure).toHaveText(/\S/)
      await expect(page.getByTestId('newsletter-notice'), failure).toBeHidden()
      await expect(page.getByTestId('newsletter-email'), failure).toHaveValue(typed)
      expect(sent.length, failure).toBeGreaterThan(0)
    }
  })
})
