import { randomUUID } from 'node:crypto'
import { request as playwrightRequest } from '@playwright/test'
import { signInAsAdmin } from '../../support/admin'
import { adminToken } from '../../support/checkout'
import { API_URL, csrf } from '../../support/csrf'
import { expect, test } from '../../support/fixtures'
import { agentCall } from '../../support/proposals'

// An admin's agent is not sent customer emails, and cannot search one out: at the store's MCP endpoint, on its default
// config, part of an address finds nobody and the whole address finds its customer. The admin's own search still finds
// by part.

/** A registered customer alone at a domain of its own, so part of the address is nobody else's. */
async function registered(): Promise<{ id: string; email: string }> {
  const shopper = await playwrightRequest.newContext()
  try {
    const email = `robin@w${randomUUID().slice(0, 8)}.test`
    const res = await shopper.post(`${API_URL}/api/auth/register`, {
      headers: await csrf(shopper),
      data: { email, password: 'TestPassword123!', firstName: 'Bea', lastName: 'Browser' },
    })
    expect(res.ok(), `POST /api/auth/register: ${await res.text()}`).toBe(true)
    const { data } = (await res.json()) as { data: { customer: { id: string } } }
    return { id: data.customer.id, email }
  } finally {
    await shopper.dispose()
  }
}

test.describe('A withheld email in search', () => {
  // Kills: an endpoint whose surface is built without the fields it withholds, or a route that does not know an
  // agent's call from the admin's; the admin's own search narrowed with it.
  test("AC-4: an agent at POST /api/mcp finds no customer by the part of an address from @ on and is told wholeMatchOnly holds email, finds the customer by the whole address without being sent it, and the admin's Customers search still finds them by that part", async ({
    page,
    request,
  }) => {
    const customer = await registered()
    const part = customer.email.slice(customer.email.indexOf('@'))
    const token = await adminToken(request)
    const find = async (q: string) => {
      const answer = await agentCall(request, token, 'admin_customers_list', { q })
      expect(answer.isError, JSON.stringify(answer.structured)).toBe(false)
      const customers = answer.structured['customers'] as Array<{ id: string }>
      return { ids: customers.map((c) => c.id), structured: answer.structured }
    }

    const byPart = await find(part)
    const byWhole = await find(customer.email)

    expect(byPart.ids, `customers an agent finds by ${part}`).toEqual([])
    expect(byPart.structured['wholeMatchOnly']).toContain('email')
    expect(byWhole.ids, 'customers an agent finds by the whole address').toEqual([customer.id])
    expect(JSON.stringify(byWhole.structured)).not.toContain(customer.email)

    await signInAsAdmin(page)
    await page.goto('customers')
    await page.getByPlaceholder('Search by name or email...').fill(part)
    await expect(page.locator('[data-testid^="admin-customers-row-"]')).toHaveCount(1, {
      timeout: 15_000,
    })
    await expect(page.getByTestId(`admin-customers-row-${customer.id}`)).toContainText(
      customer.email,
    )
  })
})
