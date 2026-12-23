import { randomUUID } from 'node:crypto'
import type { APIRequestContext, Page } from '@playwright/test'
import { adminToken } from '../support/checkout'
import { API_URL, csrf } from '../support/csrf'
import { expect, test } from '../support/fixtures'

// On both templates a category's page reads the category's own copy: a set SEO title is the whole <title>, a set SEO
// description the meta description, and its buying guide shows under the product grid as plain paragraphs. All three
// are in the server's response body, so a crawler that runs no script reads them. Blank fields keep today's page.

interface Copy {
  description: string
  seoTitle: string
  seoDescription: string
  guide: string
}

/** A category made through the admin API with one product in it, once the storefront's reads list both. */
async function makeCategory(
  request: APIRequestContext,
  token: string,
  name: string,
  copy: Copy,
): Promise<string> {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-')
  const headers = { ...(await csrf(request)), authorization: `Bearer ${token}` }
  const made = await request.post(`${API_URL}/api/admin/categories`, {
    headers,
    data: { slug, name, ...copy },
  })
  expect(made.status(), `POST /api/admin/categories: ${await made.text()}`).toBe(201)
  const { id } = ((await made.json()) as { data: { id: string } }).data
  const product = await request.post(`${API_URL}/api/admin/products`, {
    headers,
    data: {
      slug: `in-${slug}`,
      name: `In ${name}`,
      status: 'active',
      categoryIds: [id],
      variants: [{ sku: `IN-${slug}`, name: 'Default', priceMinor: 1500, stock: 3, options: [] }],
    },
  })
  expect(product.status(), `POST /api/admin/products: ${await product.text()}`).toBe(201)
  await expect
    .poll(
      async () => {
        const listed = await request.get(`${API_URL}/api/products?category=${slug}`)
        const categories = await request.get(`${API_URL}/api/categories`)
        const items = ((await listed.json()) as { data: { items: Array<{ slug: string }> } }).data
          .items
        const known = ((await categories.json()) as { data: Array<{ slug: string }> }).data
        return [items.map((p) => p.slug), known.some((c) => c.slug === slug)]
      },
      { message: `the storefront's reads of ${slug}`, timeout: 10_000 },
    )
    .toEqual([[`in-${slug}`], true])
  return slug
}

/** What the response body of `path` holds, parsed without running it: the head, and the guide after the grid. */
async function servedPage(page: Page, path: string) {
  const res = await page.request.get(path)
  expect(res.status(), `GET ${path}`).toBe(200)
  return page.evaluate(
    (html) => {
      const doc = new DOMParser().parseFromString(html, 'text/html')
      const grid = doc.querySelector('nymbal-product-grid')
      const guides = Array.from(doc.querySelectorAll('[data-testid="buying-guide"]'))
      return {
        title: doc.title,
        description: doc.querySelector('meta[name="description"]')?.getAttribute('content') ?? null,
        guides: guides.map((guide) => ({
          heading: guide.querySelector('h2')?.textContent?.trim() ?? null,
          paragraphs: Array.from(guide.querySelectorAll('p')).map((p) => p.textContent?.trim()),
          afterGrid:
            grid !== null &&
            (grid.compareDocumentPosition(guide) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
        })),
      }
    },
    await res.text(),
  )
}

test.describe('A category page reads the category’s SEO fields and buying guide', () => {
  // Kills: a page that still reads the category from the list, which carries none of the three; a guide that appears
  // only once the page's script has run, or is written into the page as markup; an empty meta description or an empty
  // guide section for a category with no copy.
  test('AC-6: the response body of a category with both SEO fields and a two-paragraph guide has them as its <title>, its meta description and a guide of two paragraphs after the grid, whose <script> shows as text and never runs; one with the three blank has "<name> | Nymbal", its description and no guide', async ({
    page,
    request,
  }) => {
    test.setTimeout(90_000)
    const token = await adminToken(request)
    const tag = randomUUID().slice(0, 8)
    const paragraphs = [
      `Start with the bulb, not the shade ${tag}.`,
      'Then the reach <script>window.__guide=1</script> of the arm.',
    ]
    const copy = {
      description: 'Lamps for a desk.',
      seoTitle: `Reading lamps ${tag} for every desk`,
      seoDescription: `Warm, dimmable desk lamps ${tag}, chosen for long evenings.`,
      guide: paragraphs.join('\n\n'),
    }
    const plainName = `Plain Lamps ${tag}`
    const set = await makeCategory(request, token, `Guided Lamps ${tag}`, copy)
    const plain = await makeCategory(request, token, plainName, {
      description: 'Lamps with nothing more to say.',
      seoTitle: '',
      seoDescription: '',
      guide: '',
    })

    expect(await servedPage(page, `/category/${set}`)).toEqual({
      title: copy.seoTitle,
      description: copy.seoDescription,
      guides: [{ heading: 'Buying guide', paragraphs, afterGrid: true }],
    })
    expect(await servedPage(page, `/category/${plain}`)).toEqual({
      title: `${plainName} | Nymbal`,
      description: 'Lamps with nothing more to say.',
      guides: [],
    })

    await page.goto(`/category/${set}`)
    await page.waitForLoadState('load')
    await expect(page.getByTestId('buying-guide').locator('p')).toHaveText(paragraphs)
    expect(await page.title()).toBe(copy.seoTitle)
    expect(
      await page.evaluate(() => (window as unknown as { __guide?: unknown }).__guide),
      'what the guide’s script would set',
    ).toBeUndefined()
  })
})
