import type { Page } from '@playwright/test'
import { isCustomProject, storeCapabilities } from '../support/capabilities'
import { adminToken, ownProduct } from '../support/checkout'
import { expect, test } from '../support/fixtures'

// A shopper whose scripts are blocked, or have not loaded yet, types an address into one of the smaller forms and
// presses Enter. Nothing happens: the page stays, the address is not in the URL, and what they typed is still there
// for the next press. The home page offers its newsletter form, and the product page its alert form, only where the
// store's email delivers (@capabilities).

test.use({ javaScriptEnabled: false })

const TYPED = 'no-scripts@nymbal.dev'

/**
 * What Enter in `field` on the page at `path` left: the page's address, the field's value, and every navigation asked
 * for from then until the page has been reloaded, so one the Enter started late is counted too.
 */
async function pressEnterIn(page: Page, path: string, field: string) {
  await page.goto(path)
  const opened = page.url()
  const input = page.getByTestId(field)
  await input.fill(TYPED)

  const navigations: string[] = []
  page.on('request', (request) => {
    if (request.isNavigationRequest()) navigations.push(`${request.method()} ${request.url()}`)
  })
  await input.press('Enter')
  const value = await input.inputValue()
  const address = page.url()
  await page.reload()
  page.removeAllListeners('request')

  return {
    left: { address, value, navigations },
    untouched: { address: opened, value: TYPED, navigations: [`GET ${opened}`] },
  }
}

test('AC-4: with scripts blocked, Enter in the forgot-password form, and in the home page’s newsletter form where the store mails, leaves the page, its address and what was typed as they were @capabilities', async ({
  page,
  request,
}, testInfo) => {
  const { delivers } = (await storeCapabilities(request)).email
  expect(delivers).toBe(isCustomProject(testInfo.project.name))
  const forms: Array<[string, string]> = [['/account/forgot-password', 'forgot-email']]
  if (delivers) forms.push(['/', 'newsletter-email'])
  for (const [path, field] of forms) {
    const { left, untouched } = await pressEnterIn(page, path, field)
    expect.soft(left, field).toEqual(untouched)
  }
})

test('AC-4: with scripts blocked, Enter in the notify-me form of an out-of-stock product’s page leaves the page, its address and what was typed as they were @capabilities', async ({
  page,
  request,
}, testInfo) => {
  const { delivers } = (await storeCapabilities(request)).email
  expect(delivers).toBe(isCustomProject(testInfo.project.name))
  const product = await ownProduct(request, await adminToken(request), 0)
  const path = `/product/${product.slug}`

  if (!delivers) {
    await page.goto(path)
    await expect(page.getByTestId('notify-me')).toHaveCount(0)
    return
  }

  const { left, untouched } = await pressEnterIn(page, path, 'notify-me-email')
  expect(left).toEqual(untouched)
})
