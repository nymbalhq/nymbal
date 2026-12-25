import { cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'
import { fakeShellApi, renderAdminShell, type Shell } from '@/tests/admin-shell'
import { polyfillRadix } from '@/tests/order-page'
import { renderWithProviders } from '@/tests/render'
import { ReviewsPage } from './ReviewsPage'

// The server stores any slug that is not blank. Each of these opens its own product, from every place that links to
// one, against a fake admin API that finds a product by the decoded path segment, as the server does.

const SLUGS = [
  '50%-off',
  '50%25-off',
  'a+b',
  'linen shirt',
  'shirts/linen',
  'why?#1',
  'рубашка',
  '亚麻衬衫',
]
const AT = '2026-11-19T10:00:00.000Z'

const products = SLUGS.map((slug, i) => ({
  id: `prod-${i}`,
  slug,
  name: `Product ${i}`,
  description: '',
  shortDescription: '',
  status: 'active',
  type: 'simple',
  seoTitle: '',
  seoDescription: '',
  media: [],
  metadata: {},
  createdAt: AT,
  updatedAt: AT,
  categoryIds: [],
  variants: [],
}))

beforeAll(polyfillRadix)
afterEach(() => vi.unstubAllGlobals())

/** The name in the product form that opened, and the slug its URL holds. */
async function opened(shell: Shell) {
  const name = await screen.findByDisplayValue(/^Product \d$/)
  return {
    name: (name as HTMLInputElement).value,
    slug: decodeURIComponent(shell.path().replace('/products/', '')),
  }
}
const expected = products.map(({ name, slug }) => ({ name, slug }))

// Kills: a detail request that puts the slug in as it is: `%` is malformed, `/` another route.
it('a direct load of each product’s URL opens that product', async () => {
  const seen = []
  for (const { slug } of products) {
    fakeShellApi({ products })
    seen.push(
      await opened(
        renderAdminShell(`/products/${encodeURIComponent(slug)}`, { productPage: true }),
      ),
    )
    cleanup()
  }
  expect(seen).toEqual(expected)
})

// Kills: a list link, a row click or a palette entry that builds the path from the bare slug.
// The palette waits out its search debounce for each slug, so it takes two: one holding `%`, one holding `/`.
const IN_PALETTE = products.filter(({ slug }) => slug === '50%-off' || slug === 'shirts/linen')

it.each([
  [
    'its name in the product list',
    async (user: ReturnType<typeof userEvent.setup>, name: string) =>
      user.click(await screen.findByRole('link', { name })),
    products,
  ],
  [
    'its row in the product list',
    async (user: ReturnType<typeof userEvent.setup>, name: string) => {
      const row = (await screen.findByRole('link', { name })).closest('tr')!
      await user.click(
        within(row)
          .getAllByRole('cell')
          .find((cell) => !cell.querySelector('a, button'))!,
      )
    },
    products,
  ],
  [
    'the command palette',
    async (user: ReturnType<typeof userEvent.setup>, name: string) => {
      await user.keyboard('{Control>}k{/Control}')
      await user.type(await screen.findByRole('combobox'), name)
      await user.click(
        await screen.findByRole('option', { name: new RegExp(name) }, { timeout: 3000 }),
      )
    },
    IN_PALETTE,
  ],
])('%s opens each product', async (_from, open, opens) => {
  const seen = []
  for (const { name } of opens) {
    fakeShellApi({ products })
    const shell = renderAdminShell('/products', { productPage: true })
    await open(userEvent.setup(), name)
    seen.push(await opened(shell))
    cleanup()
  }
  expect(seen).toEqual(opens.map(({ name, slug }) => ({ name, slug })))
})

// Kills: a review's product link built from the bare slug.
it('a review links to its product’s URL', async () => {
  const reviews = products.map((p, i) => ({
    id: `review-${i}`,
    productId: p.id,
    productName: p.name,
    productSlug: p.slug,
    orderId: null,
    rating: 5,
    title: 'Good',
    body: 'Good',
    status: 'pending',
    submittedAt: AT,
  }))
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ data: reviews })))
  renderWithProviders(<ReviewsPage />, { initialPath: '/reviews' })
  await waitFor(() =>
    expect(screen.getAllByRole('link', { name: /^Product \d$/ })).toHaveLength(SLUGS.length),
  )
  const linked = screen
    .getAllByRole('link', { name: /^Product \d$/ })
    .map((a) =>
      decodeURIComponent(new URL((a as HTMLAnchorElement).href).pathname.replace('/products/', '')),
    )
  expect(linked).toEqual(SLUGS)
})
