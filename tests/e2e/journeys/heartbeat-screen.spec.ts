import type { Page } from '@playwright/test'
import { signInAsAdmin } from '../support/admin'
import { isCustomProject } from '../support/capabilities'
import { API_URL } from '../support/csrf'
import { expect, test } from '../support/fixtures'
import { runHeartbeat } from '../support/heartbeat'

// The Heartbeat screen as the merchant opens it. The custom store (tests/e2e/fixtures/custom-providers) has the
// heartbeat on: a run its cron makes is on the screen, one click from the order it placed. The native store has it
// off: the screen says so, and still sends a test notification (@capabilities: each store asserts its own branch).

const ADMIN_BASE = `${API_URL}/admin/`

/** Signs in and opens the screen from the sidebar, as a merchant finds it. */
async function openHeartbeat(page: Page): Promise<void> {
  await signInAsAdmin(page, ADMIN_BASE)
  const entry = page.getByTestId('admin-nav-heartbeat')
  await expect(entry).toHaveText('Heartbeat')
  await entry.click()
  await expect(page).toHaveURL(new URL('heartbeat', ADMIN_BASE).href)
}

test.describe('Heartbeat screen', () => {
  test('AC-9: Heartbeat: a run the cron made is the newest on the screen and links to its cancelled order; with the heartbeat off the screen says so and a test notification still goes out @capabilities', async ({
    page,
    request,
    baseURL,
  }, testInfo) => {
    test.setTimeout(180_000)
    const runs = page.locator('[data-testid^="admin-heartbeat-run-"]:not([data-testid$="-order"])')

    if (!isCustomProject(testInfo.project.name)) {
      await openHeartbeat(page)
      await expect(page.getByTestId('admin-heartbeat-off')).toContainText('features.heartbeat')
      await page.getByTestId('admin-heartbeat-test').click()
      await expect(page.getByTestId('admin-heartbeat-test-result')).toContainText(
        'Written to the server log',
        { timeout: 20_000 },
      )
      return
    }

    // The check reads the home page and a product page, each within its own bound: a dev server compiles them first.
    const listing = await request.get(`${API_URL}/api/products?limit=1`)
    expect(listing.status(), await listing.text()).toBe(200)
    const [first] = ((await listing.json()) as { data: { items: Array<{ slug: string }> } }).data
      .items
    for (const path of ['/', `/product/${first!.slug}`]) {
      const warmed = await request.get(new URL(path, baseURL).href, { timeout: 60_000 })
      expect(warmed.status(), `GET ${path}`).toBe(200)
    }

    const run = await runHeartbeat(baseURL!)
    expect(run.code, run.output).toBe(0)
    const orderNumber = /store ok: order (\S+) placed and cancelled/.exec(run.output)?.[1] ?? ''
    expect(orderNumber, run.output).toMatch(/\S/)

    await openHeartbeat(page)
    const storeCheck = page.getByTestId('admin-heartbeat-check-store')
    await expect(storeCheck.locator('[data-status]')).toHaveText('OK')
    await expect(runs.first()).toContainText(orderNumber)
    await expect(runs.first().locator('[data-status]')).toHaveText('OK')
    await expect(page.getByTestId('admin-heartbeat-off')).toHaveCount(0)

    await runs
      .first()
      .getByTestId(/-order$/)
      .click()
    await expect(page).toHaveURL(new URL(`orders/${orderNumber}`, ADMIN_BASE).href)
    await expect(page.getByTestId('admin-order-status-badge')).toHaveText('Cancelled', {
      timeout: 15_000,
    })
  })
})
