import { randomUUID } from 'node:crypto'
import type { Locator, Page } from '@playwright/test'
import { adminToken, ownProduct, type OwnProduct } from '../support/checkout'
import { API_URL } from '../support/csrf'
import { expect, test } from '../support/fixtures'
import { newShopper, registerThroughApi, type Shopper } from '../support/passwords'
import { formReady, signIn, submitSignInForm } from '../support/sign-in'
import { cartLines, cartQty } from '../support/variants'

// On both templates: a guest who signs in keeps their guest lines and gets the lines their account already held, in
// one cart, on /cart and in the mini-cart badge; the badge and the drawer follow a sign-in and a sign-out with nothing
// reloaded by the shopper; a cart filled while signed in is there at the shopper's next sign-in and never the next
// person's at that browser; and a /cart line's name leads to its product page.

const PASSWORD = 'TestPassword123!'
const CART_COOKIE = 'nymbal.cart'
const REFRESH_COOKIE = 'nymbal.refresh'
/** The key in `localStorage` that tells a page load the browser has a session to restore. */
const SESSION_HINT = 'nymbal.auth.session'

const onAccountHome = (url: URL): boolean => url.pathname.replace(/\/$/, '') === '/account'
const onLogin = (url: URL): boolean => url.pathname.replace(/\/$/, '') === '/account/login'

/** Sets the PDP's quantity selector to `qty`, adds, and waits for the API cart to hold `qty` more of the variant. */
async function addFromPdp(page: Page, product: OwnProduct, qty: number): Promise<void> {
  await page.goto(`/product/${product.slug}`)
  await page.waitForLoadState('networkidle')
  const pdp = page.locator('main')
  const before = await cartQty(page, product.variantId)
  const input = pdp.getByTestId('qty-input')
  await expect(input).toHaveValue('1', { timeout: 15_000 })
  if (qty !== 1) {
    await input.fill(String(qty))
    await expect(input).toHaveValue(String(qty))
  }
  await pdp.getByTestId('add-to-cart').click()
  await expect.poll(() => cartQty(page, product.variantId), { timeout: 10_000 }).toBe(before + qty)
}

/** Registers through the storefront's own form, which signs the browser in. */
async function register(page: Page, email: string): Promise<void> {
  await page.goto('/account/register')
  await formReady(page, 'nymbal-register-form')
  const form = page.getByTestId('register-form')
  await form.getByLabel('First Name', { exact: true }).fill('Ada')
  await form.getByLabel('Last Name', { exact: true }).fill('Merge')
  await form.getByTestId('register-email').fill(email)
  // Next asks for the password twice, Astro once: every password field gets the same one.
  const passwords = form.locator('input[type="password"]')
  for (let i = 0; i < (await passwords.count()); i += 1) await passwords.nth(i).fill(PASSWORD)
  await form.locator('button[type="submit"]').click()
  await page.waitForURL(onAccountHome, { timeout: 15_000 })
}

const sumOf = (lines: Array<{ qty: number }>): number => lines.reduce((n, l) => n + l.qty, 0)

const badgeOf = (page: Page): Locator => page.getByTestId('mini-cart-badge')

/**
 * The badge comes to equal the sum of `GET /api/cart`, which is `qty`. The badge is waited for: the sign-in page can be
 * reached before the page that reads the cart again has loaded, so its URL alone says nothing about the badge.
 */
async function expectBadgeIsCart(page: Page, qty: number, when: string): Promise<void> {
  const sum = sumOf(await cartLines(page))
  expect(sum, `${when}: GET /api/cart`).toBe(qty)
  await expect(badgeOf(page), `${when}: the badge`).toHaveText(sum === 0 ? '' : String(sum), {
    timeout: 10_000,
  })
}

test.describe('The cart at sign-in', () => {
  test('AC-12: cart.sign-in-merge: an account holding X × 2 (added in another browser, then registered), a guest adding X × 3 and Y × 1 then signing in: /cart shows X × 5 and Y × 1, and the mini-cart badge equals 6 and the GET /api/cart sum, before and after a reload', async ({
    page,
    browser,
    baseURL,
    request,
  }) => {
    test.setTimeout(120_000)
    const token = await adminToken(request)
    const X = await ownProduct(request, token, 50)
    const Y = await ownProduct(request, token, 50)
    const email = `merge-${randomUUID().slice(0, 8)}@e2e.test`
    const account = { X: 2 }
    const guest = { X: 3, Y: 1 }

    // The account's cart, made through the storefront in a browser of its own.
    const other = await browser.newContext({ ...(baseURL !== undefined && { baseURL }) })
    try {
      const elsewhere = await other.newPage()
      await addFromPdp(elsewhere, X, account.X)
      await register(elsewhere, email)
    } finally {
      await other.close()
    }

    await addFromPdp(page, X, guest.X)
    await addFromPdp(page, Y, guest.Y)
    await signIn(page, email, PASSWORD)
    await page.waitForURL(onAccountHome, { timeout: 15_000 })

    const expected = new Map([
      [X.variantId, account.X + guest.X],
      [Y.variantId, guest.Y],
    ])
    await page.goto('/cart')
    for (const reloaded of [false, true]) {
      if (reloaded) await page.reload()
      const label = reloaded ? 'after a reload' : 'before a reload'
      const lines = await cartLines(page)
      expect(lines.map((l) => [l.variantId, l.qty]).sort(), `${label}: GET /api/cart`).toEqual(
        [...expected].sort(),
      )
      for (const [variantId, qty] of expected) {
        await expect(
          page.locator('main').getByTestId(`cart-item-${variantId}`).getByTestId('qty-input'),
          `${label}: /cart line ${variantId}`,
        ).toHaveValue(String(qty), { timeout: 15_000 })
      }
      expect(sumOf(lines), label).toBe(account.X + guest.X + guest.Y)
      await expect(page.getByTestId('mini-cart-badge'), `${label}: badge`).toHaveText(
        String(sumOf(lines)),
        { timeout: 10_000 },
      )
    }
  })
})

test.describe('The cart badge follows the session', () => {
  // Kills: a sign-out that moves to the sign-in page without the cart being read again, so the next person at the
  // browser sees the last shopper's count and lines.
  test('AC-1: a guest with X in the cart signs in and the badge reads 1; signing out from the account page leaves the badge with no count and the drawer empty, with no reload', async ({
    page,
    request,
  }) => {
    test.setTimeout(90_000)
    const X = await ownProduct(request, await adminToken(request), 10)
    const shopper = newShopper('badge-out')
    await registerThroughApi(shopper)
    await addFromPdp(page, X, 1)
    await signIn(page, shopper.email, shopper.password)
    await page.waitForURL(onAccountHome, { timeout: 15_000 })
    await expectBadgeIsCart(page, 1, 'signed in')

    await page
      .getByRole('navigation', { name: 'Account navigation' })
      .getByRole('button', { name: /sign out|log ?out/i })
      .click()
    // The plain address: a `?redirect=` would send the next person to sign in to the last shopper's page.
    const onPlainLogin = (url: URL): boolean => onLogin(url) && url.search === ''
    await page.waitForURL(onPlainLogin, { timeout: 15_000 })

    await expectBadgeIsCart(page, 0, 'signed out')
    await formReady(page, 'nymbal-mini-cart')
    await formReady(page, 'nymbal-cart-drawer')
    await page.getByTestId('mini-cart').click()
    const drawer = page.getByTestId('cart-drawer')
    await expect(drawer).toBeInViewport({ timeout: 10_000 })
    await expect(drawer).toContainText('Your cart is empty')
    await expect(drawer.getByTestId(`cart-item-${X.variantId}`)).toHaveCount(0)
    expect(new URL(page.url()).search, 'still the plain sign-in address').toBe('')
  })

  // Kills: a sign-in that moves to the account page without the cart being read again, so the badge keeps the count of
  // the browser's guest cart and misses what the account already held.
  test('AC-2: an account holding X × 2 (added in another browser), a guest adding Y × 1 then signing in: on the account page the badge equals 3 and the GET /api/cart sum, with no reload', async ({
    page,
    browser,
    baseURL,
    request,
  }) => {
    test.setTimeout(120_000)
    const token = await adminToken(request)
    const X = await ownProduct(request, token, 10)
    const Y = await ownProduct(request, token, 10)
    const email = `badge-in-${randomUUID().slice(0, 8)}@e2e.test`
    const held = 2
    const guest = 1

    const other = await browser.newContext({ ...(baseURL !== undefined && { baseURL }) })
    try {
      const elsewhere = await other.newPage()
      await addFromPdp(elsewhere, X, held)
      await register(elsewhere, email)
    } finally {
      await other.close()
    }

    await addFromPdp(page, Y, guest)
    await page.goto('/account/login')
    await expectBadgeIsCart(page, guest, 'before the sign-in')
    await submitSignInForm(page, email, PASSWORD)
    await page.waitForURL(onAccountHome, { timeout: 15_000 })

    await expectBadgeIsCart(page, held + guest, 'signed in')
  })

  // Kills: the account guard moving to the sign-in page without a page load once this browser's own session has ended
  // (the guard unmounts the devices list before the list's own event is heard), so the cart is not read again.
  test('AC-3: a signed-in shopper with X in the cart ends this device’s session from the profile’s devices list: on the sign-in page the badge has no count, with no reload', async ({
    page,
    request,
  }) => {
    test.setTimeout(90_000)
    const X = await ownProduct(request, await adminToken(request), 10)
    const shopper = newShopper('badge-device')
    await registerThroughApi(shopper)
    await addFromPdp(page, X, 1)
    await signIn(page, shopper.email, shopper.password)
    await page.waitForURL(onAccountHome, { timeout: 15_000 })
    await page.goto('/account/profile')
    const thisDevice = page
      .locator('nymbal-session-list')
      .getByTestId('session-row')
      .filter({ has: page.getByTestId('session-current') })
    await expect(thisDevice).toHaveCount(1, { timeout: 15_000 })
    await expectBadgeIsCart(page, 1, 'on the profile page')

    await thisDevice.getByTestId('session-end').click()
    await page.waitForURL(onLogin, { timeout: 15_000 })

    await expectBadgeIsCart(page, 0, 'this device signed out')
  })

  // Kills: a sign-in or a sign-out that leaves the page it moves from in the history, so Back shows the sign-in form
  // with the last shopper's password typed in, or a signed-in account page.
  test('AC-4: after signing in and signing out, Back goes to the page the shopper was on before signing in, not to the filled sign-in form or an account page', async ({
    page,
  }) => {
    test.setTimeout(90_000)
    const shopper = newShopper('badge-back')
    await registerThroughApi(shopper)
    await page.goto('/cart')
    await signIn(page, shopper.email, shopper.password)
    await page.waitForURL(onAccountHome, { timeout: 15_000 })
    await page
      .getByRole('navigation', { name: 'Account navigation' })
      .getByRole('button', { name: /sign out|log ?out/i })
      .click()
    await page.waitForURL(onLogin, { timeout: 15_000 })

    await page.goBack()
    await expect(page, 'Back after the sign-out').toHaveURL((url) => url.pathname === '/cart', {
      timeout: 15_000,
    })
  })
})

test.describe('The cart on a shared computer', () => {
  /** Signs in through the page and waits for the account page. */
  async function signInAs(page: Page, shopper: Shopper): Promise<void> {
    await signIn(page, shopper.email, shopper.password)
    await page.waitForURL(onAccountHome, { timeout: 15_000 })
  }

  /** Signs `shopper` in, takes the browser's cart cookie away, as thirty days do, then adds from the product page. */
  async function fillWhileSignedIn(
    page: Page,
    shopper: Shopper,
    product: OwnProduct,
    qty: number,
  ): Promise<void> {
    await signInAs(page, shopper)
    await page.waitForLoadState('networkidle')
    await page.context().clearCookies({ name: CART_COOKIE })
    await addFromPdp(page, product, qty)
  }

  /** Opens /cart: its line for the product, the badge and `GET /api/cart` all say `qty`, and hold nothing else. */
  async function expectCartPage(
    page: Page,
    product: OwnProduct,
    qty: number,
    when: string,
  ): Promise<void> {
    await page.goto('/cart')
    await expectBadgeIsCart(page, qty, when)
    const main = page.locator('main')
    if (qty > 0) {
      await expect(
        main.getByTestId(`cart-item-${product.variantId}`).getByTestId('qty-input'),
        `${when}: the /cart line`,
      ).toHaveValue(String(qty), { timeout: 15_000 })
    } else {
      await expect(main.getByTestId('continue-shopping')).toBeVisible({ timeout: 15_000 })
    }
    await expect(main.locator('[data-testid^="cart-item-"]'), `${when}: /cart lines`).toHaveCount(
      qty > 0 ? 1 : 0,
    )
  }

  // Kills: a cart made for a signed-in shopper with no owner: the sign-out drops the browser's only pointer to it, and
  // their return shows nothing.
  test('AC-9: a shopper whose cart cookie ran out while signed in adds X and signs out: /cart is empty; they sign in again: /cart and the badge show X', async ({
    page,
    request,
  }) => {
    test.setTimeout(120_000)
    const X = await ownProduct(request, await adminToken(request), 10)
    const shopper = newShopper('shared-return')
    await registerThroughApi(shopper)
    await fillWhileSignedIn(page, shopper, X, 2)

    await page.goto('/account')
    await page
      .getByRole('navigation', { name: 'Account navigation' })
      .getByRole('button', { name: /sign out|log ?out/i })
      .click()
    await page.waitForURL(onLogin, { timeout: 15_000 })
    await expectCartPage(page, X, 0, 'signed out')

    await signInAs(page, shopper)
    await expectCartPage(page, X, 2, 'signed in again')
  })

  // Kills: a cart made for a signed-in shopper with no owner: the next person to sign in at that browser takes it.
  test('AC-9: a shopper whose cart cookie ran out while signed in adds X, and their session ends with no sign-out; another shopper signs in at that browser: /cart, the badge and GET /api/cart hold no X', async ({
    page,
    request,
  }) => {
    test.setTimeout(120_000)
    const X = await ownProduct(request, await adminToken(request), 10)
    const [first, next] = [newShopper('shared-first'), newShopper('shared-next')]
    await registerThroughApi(first)
    await registerThroughApi(next)
    await fillWhileSignedIn(page, first, X, 2)
    const left = (await page.context().cookies(API_URL)).find((c) => c.name === CART_COOKIE)?.value

    await page.context().clearCookies({ name: REFRESH_COOKIE })
    await page.evaluate((key) => localStorage.removeItem(key), SESSION_HINT)
    // The cart is still this browser's to show: only its owner's session has ended.
    await expectCartPage(page, X, 2, 'the session ended')

    await signInAs(page, next)
    await expectCartPage(page, X, 0, 'another shopper signed in')
    const now = (await page.context().cookies(API_URL)).find((c) => c.name === CART_COOKIE)?.value
    expect(now, 'the browser’s cart').not.toBe(left)
  })
})

test.describe('The cart line link', () => {
  test('AC-13: cart.line-link: the /cart line name links to /product/<slug>, and following it lands on that product’s page (200, its name in the heading)', async ({
    page,
    request,
  }) => {
    test.setTimeout(60_000)
    const product = await ownProduct(request, await adminToken(request), 10)
    await addFromPdp(page, product, 1)
    const href = `/product/${encodeURIComponent(product.slug)}`

    await page.goto('/cart')
    const link = page
      .locator('main')
      .getByTestId(`cart-item-${product.variantId}`)
      .getByRole('link', { name: product.name })
    await expect(link).toHaveAttribute('href', href, { timeout: 15_000 })
    await link.click()

    await page.waitForURL((url) => url.pathname === href, { timeout: 15_000 })
    expect((await page.request.get(page.url())).status()).toBe(200)
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(product.name)
  })
})
