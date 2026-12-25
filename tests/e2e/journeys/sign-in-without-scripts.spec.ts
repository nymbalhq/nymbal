import { expect, test } from '../support/fixtures'
import { API_URL, csrf } from '../support/csrf'
import { newShopper, registerThroughApi } from '../support/passwords'

// A shopper whose scripts are blocked, or have not loaded yet, presses Enter in the sign-in form. The browser posts it:
// the same page comes back with the form empty, what they typed is not in the address, and they are not signed in.

test.use({ javaScriptEnabled: false })

test('with scripts blocked, Enter in the sign-in form shows the page again, empty and not signed in, with nothing typed in the address', async ({
  page,
}) => {
  const shopper = newShopper('no-scripts')
  await registerThroughApi(shopper)
  await page.goto('/account/login?redirect=%2Faccount%2Forders')
  const opened = page.url()
  await page.getByTestId('login-email').fill(shopper.email)
  await page.getByTestId('login-password').fill(shopper.password)

  const submitted = page.waitForResponse((r) => r.request().isNavigationRequest())
  await page.getByTestId('login-password').press('Enter')
  const response = await submitted

  expect({ url: response.url(), status: response.status() }).toEqual({ url: opened, status: 200 })
  await expect(page).toHaveURL(opened)
  await expect(page.getByTestId('login-email')).toHaveValue('')
  await expect(page.getByTestId('login-password')).toHaveValue('')

  // A sign-in leaves this browser a refresh cookie, which the API renews the session from.
  const post = async (path: string, data: object): Promise<number> =>
    (
      await page.request.post(`${API_URL}${path}`, { headers: await csrf(page.request), data })
    ).status()
  expect(await post('/api/auth/refresh', {}), 'a refresh after the form').toBe(401)
  expect(await post('/api/auth/login', shopper), 'a sign-in through the API').toBe(200)
  expect(await post('/api/auth/refresh', {}), 'a refresh after that sign-in').toBe(200)
})
