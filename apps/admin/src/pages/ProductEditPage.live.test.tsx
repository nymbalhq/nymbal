import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { QueryClient } from '@tanstack/react-query'
import { Route, Routes } from 'react-router-dom'
import type { ProductSnapshot, Variant } from '@nymbalhq/types'
import { renderWithProviders } from '@/tests/render'
import { ProductEditPage } from './ProductEditPage'

// The product page while its product changes elsewhere: a new copy of the product reaches the detail query as a stream
// frame's invalidation brings it (the query refetched against a fake admin API whose product the test changes). The
// routes are laid out as the admin's router lays them out: `products/new` and `products/:slug` siblings rendering one
// page with no key, so a navigation between products keeps the page instance.

const AT = '2026-11-19T10:00:00.000Z'

function variant(productId: string, i: number, stock: number): Variant {
  return {
    id: `${productId}-var-${i}`,
    productId,
    sku: `${productId.toUpperCase()}-${i}`,
    name: `Size ${i}`,
    priceMinor: 2500 + 100 * i,
    compareAtPriceMinor: null,
    weightGrams: null,
    dimensions: null,
    stock,
    lowStockThreshold: 2,
    options: [{ name: 'Size', value: `S${i}` }],
    status: 'active',
    createdAt: AT,
    updatedAt: AT,
  }
}

function product(id: string, slug: string, name: string, description: string): ProductSnapshot {
  return {
    id,
    slug,
    name,
    description,
    shortDescription: '',
    status: 'active',
    type: 'variable',
    seoTitle: '',
    seoDescription: '',
    media: [],
    metadata: {},
    categoryIds: [],
    createdAt: AT,
    updatedAt: AT,
    variants: [variant(id, 0, 5), variant(id, 1, 3)],
  }
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

type VariantEntry = { id: string } & Partial<Pick<Variant, 'priceMinor' | 'gtin' | 'weightGrams'>>
type Patch = Omit<Partial<ProductSnapshot>, 'variants'> & { variants?: VariantEntry[] }

const WRITTEN = [
  'name',
  'description',
  'shortDescription',
  'status',
  'type',
  'seoTitle',
  'seoDescription',
  'media',
  'metadata',
  'brand',
  'taxCode',
  'categoryIds',
]

/**
 * The admin products API over `products`, by id or slug. A PATCH writes the product fields the server's update writes,
 * and of each variant it names the price, GTIN and weight it gives; a POST creates a product under a slug the server makes unique. `change` is an edit made elsewhere.
 */
function fakeApi(products: ProductSnapshot[]) {
  const byId = new Map(products.map((p) => [p.id, p]))
  const patches: Array<{ id: string; body: Patch }> = []
  const posts: Array<Record<string, unknown>> = []
  const find = (idOrSlug: string) =>
    byId.get(idOrSlug) ?? [...byId.values()].find((p) => p.slug === idOrSlug)

  vi.stubGlobal('fetch', async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input instanceof Request ? input.url : input), 'http://localhost/')
    const method = (init.method ?? 'GET').toUpperCase()
    if (url.pathname === '/api/csrf') return json({ data: { token: 'tok' } })
    if (url.pathname === '/api/admin/me') {
      return json({
        data: {
          userId: 'admin-1',
          roles: ['admin'],
          storeName: 'Test Store',
          environment: 'development',
          currency: 'GBP',
        },
      })
    }
    const one = /^\/api\/admin\/products\/([^/]+)$/.exec(url.pathname)
    if (method === 'GET' && one) {
      const found = find(decodeURIComponent(one[1]!))
      return found
        ? json({ data: found })
        : json({ error: { code: 'product.not_found', message: 'Product not found' } }, 404)
    }
    if (method === 'PATCH' && one) {
      const id = decodeURIComponent(one[1]!)
      const body = JSON.parse(String(init.body)) as Patch
      patches.push({ id, body })
      const current = byId.get(id)!
      // The fields the update writes (services/product-service.ts): never the slug or the id.
      const written = Object.fromEntries(
        Object.entries(body).filter(([field]) => WRITTEN.includes(field)),
      )
      const next: ProductSnapshot = {
        ...current,
        ...written,
        variants: current.variants.map((v) => {
          const { priceMinor, gtin, weightGrams } = body.variants?.find((e) => e.id === v.id) ?? {}
          return {
            ...v,
            ...(priceMinor !== undefined && { priceMinor }),
            ...(gtin !== undefined && { gtin }),
            ...(weightGrams !== undefined && { weightGrams }),
          }
        }),
      }
      byId.set(id, next)
      return json({ data: next })
    }
    if (method === 'POST' && url.pathname === '/api/admin/products') {
      const body = JSON.parse(String(init.body)) as ProductSnapshot
      posts.push(body as unknown as Record<string, unknown>)
      const created: ProductSnapshot = {
        ...product('prod-new', `${body.slug}-2`, body.name, 'Written by the server.'),
        variants: [],
      }
      byId.set(created.id, created)
      return json({ data: created }, 201)
    }
    return json({ error: { code: 'not_mocked', message: url.pathname } }, 404)
  })

  return {
    patches,
    posts,
    current: (id: string) => byId.get(id)!,
    change: (id: string, edit: (p: ProductSnapshot) => ProductSnapshot) => {
      byId.set(id, edit(byId.get(id)!))
    },
  }
}

/** What a product frame does to the page's cache: invalidate the products queries, then wait for the refetch. */
async function streamBringsNewCopy(qc: QueryClient, slug: string): Promise<void> {
  const key = ['products', 'detail', slug]
  const before = qc.getQueryState(key)?.dataUpdatedAt ?? 0
  await act(async () => {
    await qc.invalidateQueries({ queryKey: ['products'] })
  })
  await waitFor(() => {
    const state = qc.getQueryState(key)
    expect(state?.fetchStatus, 'the detail refetch').toBe('idle')
    expect(state?.dataUpdatedAt ?? 0, 'a new copy in the detail query').toBeGreaterThan(before)
  })
}

function renderAt(initialPath: string) {
  return renderWithProviders(
    <Routes>
      <Route path="/products/new" element={<ProductEditPage />} />
      <Route path="/products/:slug" element={<ProductEditPage />} />
    </Routes>,
    { initialPath, dataRouter: true },
  )
}

const nameField = () => screen.getByTestId('admin-product-name')
const descriptionField = () => screen.getByPlaceholderText('Describe this product...')
const slugField = () => screen.getByPlaceholderText('classic-white-t-shirt')
const priceField = (p: ProductSnapshot, i: number) =>
  screen.getByTestId(`admin-product-variant-price-${p.variants[i]!.id}`) as HTMLInputElement
const pricesShown = (p: ProductSnapshot) => p.variants.map((_, i) => priceField(p, i).value)
/** Each PATCH's variant entries, whole: a variant left alone has none, and a field left alone is not in its entry. */
const variantsSent = (api: ReturnType<typeof fakeApi>) => api.patches.map(({ body }) => body.variants)

async function openVariants(user: ReturnType<typeof userEvent.setup>, p: ProductSnapshot) {
  await waitFor(() => expect(nameField()).toHaveValue(p.name))
  await user.click(screen.getByTestId('admin-product-tab-variants'))
  await screen.findByTestId(`admin-product-variant-price-${p.variants[0]!.id}`)
}

function repriceElsewhere(api: ReturnType<typeof fakeApi>, id: string, prices: number[]) {
  api.change(id, (p) => ({
    ...p,
    variants: p.variants.map((v, i) => ({ ...v, priceMinor: prices[i]! })),
  }))
}

/** Holds each PATCH until `release`, as a slow server would; `waiting` counts the PATCHes sent so far. */
function holdPatches() {
  const answer = globalThis.fetch
  let open!: () => void
  const released = new Promise<void>((resolve) => {
    open = resolve
  })
  let waiting = 0
  vi.stubGlobal('fetch', async (input: string | URL | Request, init: RequestInit = {}) => {
    if ((init.method ?? 'GET').toUpperCase() === 'PATCH') {
      waiting += 1
      await released
    }
    return answer(input, init)
  })
  return { waiting: () => waiting, release: () => act(async () => open()) }
}

const saveButton = () => screen.getByTestId('admin-product-save')
const marked = () => screen.queryByText('Unsaved changes') !== null

/** The Summary's Total stock, which reads the detail query's copy, not the form. */
const totalStockShown = () => Number(screen.getByText('Total stock').nextElementSibling?.textContent)

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('AC-10: a new copy of the product never replaces an unsaved edit, and an edit belongs to one product', () => {
  it('AC-10: a new copy shows while the form is clean; after typing, a new copy leaves every typed field as typed and Save sends them alone; after the save the form shows the PATCH answer and takes new copies again', async () => {
    const linen = product('prod-a', 'linen-shirt', 'Linen Shirt', 'Loose and light.')
    const api = fakeApi([linen])
    const user = userEvent.setup()
    const { queryClient } = renderAt(`/products/${linen.slug}`)
    await waitFor(() => expect(nameField()).toHaveValue(linen.name))

    api.change(linen.id, (p) => ({
      ...p,
      name: 'Linen Shirt, renamed elsewhere',
      variants: p.variants.map((v) => ({ ...v, stock: v.stock + 4 })),
    }))
    await streamBringsNewCopy(queryClient, linen.slug)
    await waitFor(() => expect(nameField()).toHaveValue('Linen Shirt, renamed elsewhere'))

    fireEvent.change(nameField(), { target: { value: 'Linen Shirt, typed here' } })
    fireEvent.change(descriptionField(), { target: { value: 'Typed here too.' } })
    api.change(linen.id, (p) => ({
      ...p,
      name: 'Renamed elsewhere again',
      description: 'Described elsewhere.',
      variants: p.variants.map((v) => ({ ...v, stock: 1 })),
    }))
    await streamBringsNewCopy(queryClient, linen.slug)
    await waitFor(() => expect(totalStockShown(), 'the page has the new copy').toBe(2))
    expect(nameField(), 'the typed name after a new copy').toHaveValue('Linen Shirt, typed here')
    expect(descriptionField(), 'the typed description after a new copy').toHaveValue(
      'Typed here too.',
    )

    await user.click(screen.getByTestId('admin-product-save'))
    await waitFor(() => expect(screen.queryByText('Unsaved changes')).toBeNull())
    expect(
      api.patches.map((p) => p.id),
      'PATCHes sent',
    ).toEqual([linen.id])
    expect(api.patches[0]!.body, 'what Save sent').toEqual({
      name: 'Linen Shirt, typed here',
      description: 'Typed here too.',
    })

    const answered = api.current(linen.id)
    await waitFor(() => expect(nameField(), 'the name after the save').toHaveValue(answered.name))
    await user.click(screen.getByTestId('admin-product-tab-variants'))
    for (const v of answered.variants) {
      expect(
        await screen.findByTestId(`admin-product-variant-stock-${v.id}`),
        `${v.id}: the stock as the PATCH answered it`,
      ).toHaveTextContent(String(v.stock))
    }

    await user.click(screen.getByRole('tab', { name: 'General' }))
    api.change(linen.id, (p) => ({ ...p, name: 'Renamed elsewhere after the save' }))
    await streamBringsNewCopy(queryClient, linen.slug)
    await waitFor(() => expect(nameField()).toHaveValue('Renamed elsewhere after the save'))
  })

  // Kills: a variant table that keeps the rows it opened with, so a price changed elsewhere is not shown; a price left
  // alone written back.
  it('prices changed elsewhere show in the open variant table while the form is clean, and editing one variant sends its price alone', async () => {
    const linen = product('prod-a', 'linen-shirt', 'Linen Shirt', 'Loose and light.')
    const api = fakeApi([linen])
    const user = userEvent.setup()
    const { queryClient } = renderAt(`/products/${linen.slug}`)
    await openVariants(user, linen)

    repriceElsewhere(api, linen.id, [3100, 3200])
    await streamBringsNewCopy(queryClient, linen.slug)
    await waitFor(() => expect(pricesShown(linen), 'before any edit').toEqual(['31.00', '32.00']))
    await user.click(priceField(linen, 0))
    await user.tab()
    expect(marked(), 'after leaving a price untouched').toBe(false)
    await user.clear(priceField(linen, 1))
    await user.type(priceField(linen, 1), '21.50')
    await user.click(screen.getByTestId('admin-product-save'))
    await waitFor(() => expect(api.patches.length, 'PATCHes sent').toBe(1))
    expect(variantsSent(api), 'the variants Save sent').toEqual([
      [{ id: linen.variants[1]!.id, priceMinor: 2150 }],
    ])

    await waitFor(() => expect(screen.queryByText('Unsaved changes')).toBeNull())
    repriceElsewhere(api, linen.id, [4100, 4200])
    await streamBringsNewCopy(queryClient, linen.slug)
    await waitFor(() => expect(pricesShown(linen), 'after the save').toEqual(['41.00', '42.00']))
  })

  // Kills: unsaved edits holding back the newest price of a variant left alone, an update elsewhere replacing a typed
  // price, an emptied field refilled under the merchant's cursor, and the 2.00 read on the way to empty sent.
  it('with one price typed and another emptied with Backspace, prices changed elsewhere leave both fields as they are, and Save sends the typed price alone', async () => {
    const linen = product('prod-a', 'linen-shirt', 'Linen Shirt', 'Loose and light.')
    const api = fakeApi([linen])
    const user = userEvent.setup()
    const { queryClient } = renderAt(`/products/${linen.slug}`)
    await openVariants(user, linen)

    fireEvent.change(priceField(linen, 1), { target: { value: '21.50' } })
    await user.click(priceField(linen, 0))
    await user.keyboard('{Backspace>5/}')
    repriceElsewhere(api, linen.id, [3100, 3200])
    await streamBringsNewCopy(queryClient, linen.slug)
    expect(pricesShown(linen), 'the fields as the merchant left them').toEqual(['', '21.50'])

    await user.click(screen.getByTestId('admin-product-save'))
    await waitFor(() => expect(api.patches.length, 'PATCHes sent').toBe(1))
    expect(variantsSent(api), 'the variants Save sent').toEqual([
      [{ id: linen.variants[1]!.id, priceMinor: 2150 }],
    ])
    expect(pricesShown(linen), 'the fields after Save').toEqual(['31.00', '21.50'])
  })

  // Kills: a finished save clearing every variant edit, so a price typed while it was in flight is dropped.
  it('a price typed while a save is in flight stays unsaved after the save answers, and the next Save sends it alone', async () => {
    const linen = product('prod-a', 'linen-shirt', 'Linen Shirt', 'Loose and light.')
    const api = fakeApi([linen])
    const held = holdPatches()
    const user = userEvent.setup()
    renderAt(`/products/${linen.slug}`)
    await openVariants(user, linen)

    fireEvent.change(priceField(linen, 0), { target: { value: '21.50' } })
    await user.click(saveButton())
    await waitFor(() => expect(held.waiting(), 'PATCHes in flight').toBe(1))
    fireEvent.change(priceField(linen, 1), { target: { value: '44.00' } })
    await held.release()
    await waitFor(() => expect(saveButton(), 'Save after the answer').toBeEnabled())
    expect({ shown: pricesShown(linen), marked: marked() }, 'after the answer').toEqual({
      shown: ['21.50', '44.00'],
      marked: true,
    })

    await user.click(saveButton())
    await waitFor(() => expect(api.patches.length, 'PATCHes sent').toBe(2))
    expect(variantsSent(api), 'the variants each Save sent').toEqual([
      [{ id: linen.variants[0]!.id, priceMinor: 2150 }],
      [{ id: linen.variants[1]!.id, priceMinor: 4400 }],
    ])
  })

  // Kills: an edit inferred by comparing values, which records no price typed at the stored one.
  it('a price typed at its stored value is kept over a price changed elsewhere, and Save sends it alone', async () => {
    const linen = product('prod-a', 'linen-shirt', 'Linen Shirt', 'Loose and light.')
    const api = fakeApi([linen])
    const user = userEvent.setup()
    const { queryClient } = renderAt(`/products/${linen.slug}`)
    await openVariants(user, linen)

    fireEvent.change(priceField(linen, 0), { target: { value: '25.0' } })
    repriceElsewhere(api, linen.id, [3100, 3200])
    await streamBringsNewCopy(queryClient, linen.slug)
    await user.click(saveButton())
    await waitFor(() => expect(api.patches.length, 'PATCHes sent').toBe(1))
    expect(variantsSent(api), 'the variants Save sent').toEqual([
      [{ id: linen.variants[0]!.id, priceMinor: 2500 }],
    ])
    expect(api.current(linen.id).variants.map((v) => v.priceMinor)).toEqual([2500, 3200])
  })

  // Kills: an edit that holds a row's GTIN and weight as well as the price typed on it.
  it('with a price typed on a row, Save sends that price alone, and the stored row keeps its GTIN and weight changed elsewhere', async () => {
    const linen = product('prod-a', 'linen-shirt', 'Linen Shirt', 'Loose and light.')
    const api = fakeApi([linen])
    const user = userEvent.setup()
    const { queryClient } = renderAt(`/products/${linen.slug}`)
    await openVariants(user, linen)

    fireEvent.change(priceField(linen, 0), { target: { value: '21.50' } })
    api.change(linen.id, (p) => ({
      ...p,
      variants: p.variants.map((v, i) =>
        i === 0 ? { ...v, gtin: '5012345678900', weightGrams: 340 } : v,
      ),
    }))
    await streamBringsNewCopy(queryClient, linen.slug)
    await user.click(saveButton())
    await waitFor(() => expect(api.patches.length, 'PATCHes sent').toBe(1))
    expect(variantsSent(api), 'the variants Save sent').toEqual([
      [{ id: linen.variants[0]!.id, priceMinor: 2150 }],
    ])
    expect(api.current(linen.id).variants[0], 'the first variant as stored').toMatchObject({
      priceMinor: 2150,
      gtin: '5012345678900',
      weightGrams: 340,
    })
  })

  it('AC-10: on /products/new, Create then shows the created product as GET /api/admin/products/:slug answers it, with no unsaved mark', async () => {
    const api = fakeApi([])
    const user = userEvent.setup()
    renderAt('/products/new')

    fireEvent.change(await screen.findByTestId('admin-product-name'), {
      target: { value: 'Cotton Tote' },
    })
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument()
    await user.click(screen.getByTestId('admin-product-save'))
    await waitFor(() => expect(api.posts.length, 'POSTs sent').toBe(1))

    const created = api.current('prod-new')
    await waitFor(() => expect(slugField(), 'the slug the server gave').toHaveValue(created.slug))
    expect(descriptionField()).toHaveValue(created.description)
    expect(screen.queryByText('Unsaved changes'), 'the unsaved mark after Create').toBeNull()
  })
})
