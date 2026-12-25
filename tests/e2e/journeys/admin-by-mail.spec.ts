import type { Browser, Locator, Page } from '@playwright/test'
import { ADMIN_EMAIL, ADMIN_PASSWORD } from '../support/admin'
import { linkTo, mailbox } from '../support/alerts'
import { isCustomProject } from '../support/capabilities'
import { API_URL, csrf } from '../support/csrf'
import { expect, test } from '../support/fixtures'
import { newShopper, RESET_PATH } from '../support/passwords'
import { formReady } from '../support/sign-in'

// A merchant gives a colleague the admin from Settings and takes it back. On the store whose email reaches Mailpit the
// colleague follows the mailed link on the storefront, chooses a password and signs in to the admin; once removed, the
// admin refuses their next sign-in though the shop still takes it. The native store mails nobody: Add says how to make
// an admin there instead, and adds none (@capabilities: each store asserts its own branch).

const ADMIN_BASE = `${API_URL}/admin/`

/** Submits the admin's sign-in form on a browser of its own; the caller asserts what follows. */
async function submitAdminSignIn(browser: Browser, email: string, password: string): Promise<Page> {
  const page = await (await browser.newContext()).newPage()
  await page.goto(new URL('login', ADMIN_BASE).href)
  await page.getByTestId('admin-login-email').fill(email)
  await page.getByTestId('admin-login-password').fill(password)
  await page.getByTestId('admin-login-submit').click()
  return page
}

/** Signs in to the admin and opens Settings from the sidebar. */
async function settingsAs(browser: Browser, email: string, password: string): Promise<Page> {
  const page = await submitAdminSignIn(browser, email, password)
  await page.getByTestId('admin-nav-settings').click({ timeout: 15_000 })
  await expect(rowOf(page, email), 'the signed-in admin’s own row').toContainText(/\byou\b/i, {
    timeout: 10_000,
  })
  return page
}

const rowOf = (page: Page, email: string): Locator =>
  page.getByTestId(/^admins-row-/).filter({ hasText: email })

test.describe('Admins in Settings', () => {
  test('AC-8: an admin added in Settings sets a password from the mailed link, signs in to the admin and is listed; once removed, their next admin sign-in is refused; a store that mails nobody adds none and names the command that does @capabilities', async ({
    page,
    browser,
  }, testInfo) => {
    test.setTimeout(150_000)
    const colleague = newShopper('colleague')
    const owner = await settingsAs(browser, ADMIN_EMAIL, ADMIN_PASSWORD)
    await owner.getByTestId('admins-add-email').fill(colleague.email)
    await owner.getByTestId('admins-add-submit').click()

    if (!isCustomProject(testInfo.project.name)) {
      await expect(owner.getByTestId('admins-message')).toContainText('nymbal admin add')
      await owner.reload()
      await expect(rowOf(owner, ADMIN_EMAIL)).toHaveCount(1)
      await expect(rowOf(owner, colleague.email)).toHaveCount(0)
      return
    }

    await expect(owner.getByTestId('admins-message')).toContainText(`We mailed ${colleague.email}`)
    const mail = await mailbox()
    const [invited] = await mail.waitFor(colleague.email, 1)
    const link = linkTo(invited!, RESET_PATH)
    // The store mails one storefront's URL; the journey opens the link's path and fragment on this project's own.
    await page.goto(`${link.pathname}${link.hash}`)
    await formReady(page, 'nymbal-reset-password-form')
    await page.getByTestId('reset-password').fill(colleague.password)
    await page.getByTestId('reset-submit').click()
    await page.waitForURL((url) => url.pathname.replace(/\/$/, '') === '/account', {
      timeout: 15_000,
    })

    const theirs = await settingsAs(browser, colleague.email, colleague.password)
    await expect(rowOf(theirs, ADMIN_EMAIL)).toHaveCount(1)

    await rowOf(owner, colleague.email)
      .getByTestId(/^admins-remove-/)
      .click()
    await owner
      .getByRole('dialog')
      .getByRole('button', { name: /^remove/i })
      .click()
    await expect(rowOf(owner, colleague.email)).toHaveCount(0)

    const refused = await submitAdminSignIn(browser, colleague.email, colleague.password)
    await expect(refused.getByTestId('admin-login-error')).toHaveText(
      'Not authorized: admin role required',
    )
    const shop = await page.request.post(`${API_URL}/api/auth/login`, {
      headers: await csrf(page.request),
      data: { email: colleague.email, password: colleague.password },
    })
    expect(shop.status(), 'the shop still takes their password').toBe(200)
    expect((await shop.json()).data.customer.email).toBe(colleague.email)
    expect((await mail.messages(colleague.email)).length, 'mails they got in all').toBe(1)
  })
})
