import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { QueryClient } from '@tanstack/react-query'
import fc from 'fast-check'
import { Route, Routes } from 'react-router-dom'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { Category, ProductSnapshot, Variant } from '@nymbalhq/types'
import {
  fakeShellApi,
  holdPatches,
  renderAdminShell,
  type Shell,
  type ShellApi,
} from '@/tests/admin-shell'
import { polyfillRadix } from '@/tests/order-page'
import { renderWithProviders } from '@/tests/render'
import { ProductEditPage } from './ProductEditPage'

// What Save sends from an existing product's page while the product also changes elsewhere: the fields this merchant
// edited and no other, whatever copy of the product the page holds. The fake admin API keeps the product and writes
// each PATCH as the server does, so a field sent back from an old copy shows both in the request and in what is
// stored. A change made elsewhere reaches the page only when a test brings it, as a stream frame does.

const AT = '2026-12-10T10:00:00.000Z'
const GTINS = ['4006381333931', '036000291452', '5012345678900'] as const

function category(id: string, name: string, position: number): Category {
  return {
    id,
    name,
    slug: id,
    description: '',
    seoTitle: '',
    seoDescription: '',
    guide: '',
    parentId: null,
    position,
    createdAt: AT,
  }
}

const CATEGORIES = [
  category('cat-shirts', 'Shirts', 0),
  category('cat-summer', 'Summer', 1),
  category('cat-sale', 'Sale', 2),
]
const [SHIRTS, SUMMER] = CATEGORIES.map((c) => c.id) as [string, string]

function variant(productId: string, i: number): Variant {
  return {
    id: `${productId}-var-${i}`,
    productId,
    sku: `${productId.toUpperCase()}-${i}`,
    name: `Size ${i}`,
    priceMinor: 1500 + 1000 * i,
    compareAtPriceMinor: 5000,
    weightGrams: 300 + i,
    dimensions: null,
    stock: 5,
    lowStockThreshold: 2,
    options: [{ name: 'Size', value: `S${i}` }],
    status: 'active',
    gtin: GTINS[i]!,
    createdAt: AT,
    updatedAt: AT,
  }
}

const image = (name: string, position: number) => ({
  url: `https://cdn.example.com/${name}.jpg`,
  altText: `The ${name}`,
  position,
})

/** A product with every field filled, so an emptied field is a change and a cleared one shows. */
function product(id: string, slug: string, name: string): ProductSnapshot {
  return {
    id,
    slug,
    name,
    description: `${name}: loose and light.`,
    shortDescription: `${name}, short.`,
    status: 'active',
    type: 'variable',
    seoTitle: `${name} SEO title`,
    seoDescription: `${name} SEO description`,
    brand: 'Acme',
    taxCode: 'reduced',
    media: [image('front', 0)],
    metadata: { importedFrom: 'woocommerce' },
    categoryIds: [SHIRTS],
    createdAt: AT,
    updatedAt: AT,
    variants: [variant(id, 0), variant(id, 1)],
  }
}

const LINEN = product('prod-a', 'linen-shirt', 'Linen Shirt')
const WOOL = product('prod-b', 'wool-scarf', 'Wool Scarf')
const [SMALL, LARGE] = LINEN.variants as [Variant, Variant]

const seed = (linen: Partial<ProductSnapshot> = {}): ShellApi =>
  fakeShellApi({
    products: [structuredClone({ ...LINEN, ...linen }), structuredClone(WOOL)],
    categories: CATEGORIES,
  })

const stored = (api: ShellApi, id = LINEN.id) =>
  (api.products as ProductSnapshot[]).find((p) => p.id === id)!

/** Another session's save: the stored product changes, and the page has not heard of it. */
function changeElsewhere(api: ShellApi, edit: (p: ProductSnapshot) => Partial<ProductSnapshot>) {
  api.products = (api.products as ProductSnapshot[]).map((p) =>
    p.id === LINEN.id ? { ...p, ...edit(p) } : p,
  )
}

/** What a product frame does to the page: the products queries are read again, and the page shows what they answer. */
const receive = (qc: QueryClient) =>
  act(async () => {
    await qc.invalidateQueries({ queryKey: ['products'] })
    // One more turn of the event loop: the query client tells the page of the answer on a timer of its own.
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
  })

const patches = (api: ShellApi) =>
  api.requests
    .filter((r) => r.method === 'PATCH')
    .map((r) => ({ id: r.path.replace('/api/admin/products/', ''), body: r.body }))
/** The bodies sent to the linen shirt; a PATCH of anything else would show as one more. */
const bodies = (api: ShellApi) => patches(api).map((p) => p.body)

const nameField = () => screen.getByTestId('admin-product-name')
const descriptionField = () => screen.getByPlaceholderText('Describe this product...')
const shortField = () => screen.getByPlaceholderText('Brief one-line description...')
const brandField = () => screen.getByTestId('admin-product-brand')
const taxCodeField = () => screen.getByTestId('admin-product-tax-code')
const seoTitleField = () => screen.getByPlaceholderText(shownName())
const seoDescriptionField = () =>
  screen.getByPlaceholderText('Meta description for search engines...')
const statusSelect = () => screen.getByTestId('admin-product-status')
const typeSelect = () =>
  within(screen.getByText('Product Type').parentElement!).getByRole('combobox')
const categoryBox = (id: string) =>
  screen.getByTestId(`admin-product-category-${id}`) as HTMLInputElement
const variantField = (v: Variant, field: 'price' | 'gtin' | 'weight') =>
  screen.getByTestId(`admin-product-variant-${field}-${v.id}`)
const altBoxes = () => screen.queryAllByPlaceholderText('Alt text...')
const saveButton = () => screen.getByTestId('admin-product-save')
const dialog = () => screen.queryByTestId('admin-unsaved-dialog')
const marked = () => screen.queryByText('Unsaved changes') !== null
/** The header's name, which every tab shows and the SEO title takes as its placeholder. */
const shownName = () => screen.getByRole('heading', { level: 1, hidden: true }).textContent!

const type = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } })
const save = () => fireEvent.click(saveButton())

type Tab = 'General' | 'Variants' | 'Media' | 'SEO'
const openTab = (name: Tab) =>
  fireEvent.mouseDown(screen.getByText(name, { selector: '[role=tab]' }), { button: 0 })

function choose(select: HTMLElement, option: string) {
  fireEvent.keyDown(select, { key: 'Enter' })
  fireEvent.keyDown(screen.getByRole('option', { name: option }), { key: 'Enter' })
}

/** Opens the box of the image whose alt text reads `current`, and types `next` there. */
function retypeAlt(current: string, next: string) {
  fireEvent.click(screen.getByText(current))
  const [box] = altBoxes()
  type(box!, next)
  fireEvent.blur(box!)
}

/** Once `n` PATCHes were sent and the last is answered. */
async function answered(api: ShellApi, n: number) {
  await waitFor(() => {
    expect(patches(api).length, 'PATCHes sent').toBe(n)
    expect(saveButton(), 'Save after the answer').toBeEnabled()
  })
}

async function loaded(p: ProductSnapshot) {
  await waitFor(() => expect(nameField()).toHaveValue(p.name), { timeout: 5000 })
  await screen.findByTestId(`admin-product-category-${SHIRTS}`, undefined, { timeout: 5000 })
}

/** The linen shirt's page on its own, its product, categories and currency read. */
async function openPage() {
  const page = renderWithProviders(
    <Routes>
      <Route path="/products/:slug" element={<ProductEditPage />} />
    </Routes>,
    { initialPath: `/products/${LINEN.slug}`, dataRouter: true },
  )
  await loaded(LINEN)
  openTab('Variants')
  await screen.findByTestId(`admin-product-variant-price-${SMALL.id}`)
  openTab('General')
  return page
}

/** The same page in the signed-in shell, for the ways out of it. */
async function openShell(): Promise<Shell> {
  const shell = renderAdminShell(`/products/${LINEN.slug}`, { productPage: true })
  await screen.findByTestId('admin-product-name', undefined, { timeout: 5000 })
  await loaded(LINEN)
  return shell
}

/** A cancelable `beforeunload`, as a reload or a tab close sends it: whether the page asked to stay. */
function unloadPrevented(): boolean {
  const event = new Event('beforeunload', { cancelable: true })
  window.dispatchEvent(event)
  return event.defaultPrevented
}

beforeAll(polyfillRadix)

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('Save sends what this merchant changed and nothing else', () => {
  // Kills: Save sending the form or every variant, so the copy this page loaded overwrites what others changed since.
  it('AC-1: with the name edited and seven other fields changed elsewhere that the page has not received, Save sends the name alone and the stored product keeps every change made elsewhere', async () => {
    const api = seed()
    await openPage()
    type(nameField(), 'Linen Shirt, typed here')
    changeElsewhere(api, (p) => ({
      description: 'Described elsewhere.',
      status: 'archived',
      media: [...p.media, image('back', 1)],
      categoryIds: [SUMMER],
      seoTitle: 'Titled elsewhere',
      metadata: { importedFrom: 'shopify' },
      variants: p.variants.map((v) => ({ ...v, priceMinor: v.priceMinor + 700 })),
    }))
    const elsewhere = stored(api)

    save()
    await answered(api, 1)

    expect(bodies(api)).toEqual([{ name: 'Linen Shirt, typed here' }])
    expect(stored(api)).toEqual({ ...elsewhere, name: 'Linen Shirt, typed here' })
  })

  // Kills: an empty value read as "not edited", so nothing can be cleared.
  it('AC-6: emptying each text, the tax code, one variant’s GTIN and weight, the images and the categories sends exactly those fields, each as its empty value', async () => {
    const api = seed()
    await openPage()
    for (const field of [descriptionField(), shortField(), brandField(), taxCodeField()]) {
      type(field, '')
    }
    fireEvent.click(categoryBox(SHIRTS))
    openTab('SEO')
    type(seoTitleField(), '')
    type(seoDescriptionField(), '')
    openTab('Media')
    fireEvent.click(screen.getByTitle('Remove'))
    openTab('Variants')
    type(variantField(LARGE, 'gtin'), '')
    type(variantField(LARGE, 'weight'), '')

    save()
    await answered(api, 1)

    expect(bodies(api)).toEqual([
      {
        description: '',
        shortDescription: '',
        brand: '',
        seoTitle: '',
        seoDescription: '',
        taxCode: null,
        media: [],
        categoryIds: [],
        variants: [{ id: LARGE.id, gtin: null, weightGrams: null }],
      },
    ])
  })

  // Kills: Save with nothing edited writing the whole form back; an edit found by comparing the field with the copy.
  it('AC-9: with no edit there is no mark, a reload is not held and Save sends nothing; a description typed and put back by hand is marked and is all that is sent', async () => {
    const api = seed()
    await openPage()
    const clean = { marked: marked(), held: unloadPrevented() }
    save()

    await waitFor(() => expect(saveButton()).toBeEnabled())
    type(descriptionField(), 'Something else.')
    type(descriptionField(), LINEN.description)
    const putBack = { marked: marked(), held: unloadPrevented() }
    save()
    await waitFor(() => expect(marked(), 'the mark after Save').toBe(false))

    expect({ clean, putBack }).toEqual({
      clean: { marked: false, held: false },
      putBack: { marked: true, held: true },
    })
    // The first Save would show here as a request before this one.
    expect(bodies(api)).toEqual([{ description: LINEN.description }])
  })
})

describe('a new copy under unsaved edits', () => {
  // Kills: a form frozen at the first edit; a new copy that replaces what was typed.
  it('AC-3: with the name typed, a copy with a new name, description and status shows its description and status under the typed name, and Save sends that name alone, which wins', async () => {
    const api = seed()
    const { queryClient } = await openPage()
    type(nameField(), 'Linen Shirt, typed here')
    changeElsewhere(api, () => ({
      name: 'Renamed elsewhere',
      description: 'Described elsewhere.',
      status: 'archived',
    }))
    const elsewhere = stored(api)
    await receive(queryClient)

    await waitFor(() => expect(descriptionField()).toHaveValue(elsewhere.description))
    expect(statusSelect()).toHaveTextContent('Archived')
    expect(nameField()).toHaveValue('Linen Shirt, typed here')

    save()
    await answered(api, 1)
    expect(bodies(api)).toEqual([{ name: 'Linen Shirt, typed here' }])
    expect(stored(api)).toEqual({ ...elsewhere, name: 'Linen Shirt, typed here' })
  })

  // Kills: a list edited from the copy the page first loaded, so an image added since is dropped by the save.
  it('AC-7: with the name typed, an image added elsewhere and received, then an alt text typed here, Save sends both images and the name, and no other list', async () => {
    const api = seed()
    const { queryClient } = await openPage()
    type(nameField(), 'Linen Shirt, typed here')
    const [front, back] = [image('front', 0), image('back', 1)]
    changeElsewhere(api, (p) => ({ media: [...p.media, back] }))
    await receive(queryClient)

    openTab('Media')
    retypeAlt(front.altText, 'Front, typed here')
    save()
    await answered(api, 1)

    expect(bodies(api)).toEqual([
      {
        name: 'Linen Shirt, typed here',
        media: [{ ...front, altText: 'Front, typed here' }, back],
      },
    ])
  })

  // Kills: an open alt box that stays at its position, so the text goes on the image that moved there; a box known by
  // its URL alone, which opens twice for an image listed twice.
  it('AC-7: the alt box opened on the second image is the only one open, and closes when the first image is removed elsewhere', async () => {
    const side = image('side', 1)
    const media = [image('front', 0), side, image('back', 2), { ...side, position: 3 }]
    const api = seed({ media })
    const { queryClient } = await openPage()
    openTab('Media')
    fireEvent.click(screen.getAllByText(side.altText)[0]!)
    const opened = altBoxes().map((box) => (box as HTMLInputElement).value)

    changeElsewhere(api, (p) => ({
      media: p.media.slice(1).map((m, position) => ({ ...m, position })),
    }))
    await receive(queryClient)
    await waitFor(() => expect(screen.getAllByTitle('Remove').length).toBe(media.length - 1))

    expect({
      opened,
      afterTheMove: altBoxes().map((box) => (box as HTMLInputElement).value),
    }).toEqual({ opened: [side.altText], afterTheMove: [] })
  })
})

describe('edits made around a save', () => {
  // Kills: the answer clearing the form, or dropping an edit because its field was in the save.
  it('AC-4: a name typed again, a description typed and a category ticked while a name save is in flight stay when it answers, marked, and the next Save sends exactly those three', async () => {
    const api = seed()
    const held = holdPatches()
    await openPage()
    type(nameField(), 'First name')
    save()
    await waitFor(() => expect(held.waiting(), 'PATCHes in flight').toBe(1))

    type(nameField(), 'Second name')
    type(descriptionField(), 'Typed meanwhile.')
    fireEvent.click(categoryBox(SUMMER))
    await held.release()
    await answered(api, 1)

    expect(marked(), 'the mark after the answer').toBe(true)
    expect(nameField()).toHaveValue('Second name')
    expect(descriptionField()).toHaveValue('Typed meanwhile.')
    expect(categoryBox(SUMMER).checked, 'the ticked category').toBe(true)

    save()
    await answered(api, 2)
    expect(bodies(api)).toEqual([
      { name: 'First name' },
      {
        name: 'Second name',
        description: 'Typed meanwhile.',
        categoryIds: [SHIRTS, SUMMER],
      },
    ])
    await waitFor(() => expect(marked(), 'the mark after the second answer').toBe(false))
  })

  // Kills: an edit dropped because it equals the copy the page still holds, so the undo is lost and the first text
  // stays stored.
  it('AC-4: a name put back to the old one while its save is in flight is still unsaved after the answer, and the next Save stores the old name', async () => {
    const api = seed()
    const held = holdPatches()
    await openPage()
    type(nameField(), 'A mistake')
    save()
    await waitFor(() => expect(held.waiting(), 'PATCHes in flight').toBe(1))
    type(nameField(), LINEN.name)
    await held.release()
    await answered(api, 1)
    expect({ stored: stored(api).name, marked: marked() }).toEqual({
      stored: 'A mistake',
      marked: true,
    })

    save()
    await answered(api, 2)
    expect(bodies(api)[1]).toEqual({ name: LINEN.name })
    expect(stored(api).name).toBe(LINEN.name)
  })

  // Kills: a refused save dropping the edits it carried.
  it('AC-4: a refused save keeps every edit, and the next Save sends them all with one typed since', async () => {
    const api = seed()
    const answer = globalThis.fetch
    let refused = 0
    vi.stubGlobal('fetch', async (input: string | URL | Request, init: RequestInit = {}) => {
      if ((init.method ?? 'GET').toUpperCase() !== 'PATCH' || refused > 0)
        return answer(input, init)
      refused += 1
      const error = { code: 'validation.failed', message: 'Not this time' }
      return new Response(JSON.stringify({ error }), { status: 400 })
    })
    await openPage()
    type(nameField(), 'Linen Shirt, typed here')
    choose(statusSelect(), 'Draft')
    openTab('Variants')
    type(variantField(SMALL, 'price'), '21.50')

    save()
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Not this time'))
    expect(marked(), 'the mark after the refusal').toBe(true)
    openTab('General')
    type(descriptionField(), 'Typed after the refusal.')
    save()
    await answered(api, 1)

    expect(bodies(api)).toEqual([
      {
        name: 'Linen Shirt, typed here',
        status: 'draft',
        description: 'Typed after the refusal.',
        variants: [{ id: SMALL.id, priceMinor: 2150 }],
      },
    ])
  })

  // Kills: a variant's edits held as one, so a weight typed later keeps the saved price as an edit, which hides a
  // newer price and is written over it.
  it('AC-4: a weight typed on a variant while its price is being saved is all the next Save sends for it, and a price changed elsewhere after the answer shows and stays', async () => {
    const api = seed()
    const held = holdPatches()
    const { queryClient } = await openPage()
    openTab('Variants')
    type(variantField(SMALL, 'price'), '21.50')
    fireEvent.blur(variantField(SMALL, 'price'))
    save()
    await waitFor(() => expect(held.waiting(), 'PATCHes in flight').toBe(1))
    type(variantField(SMALL, 'weight'), '750')
    await held.release()
    await answered(api, 1)

    changeElsewhere(api, (p) => ({
      variants: p.variants.map((v) => (v.id === SMALL.id ? { ...v, priceMinor: 3300 } : v)),
    }))
    await receive(queryClient)
    await waitFor(() => expect(variantField(SMALL, 'price')).toHaveValue('33.00'))
    expect(variantField(SMALL, 'weight')).toHaveValue('750')

    save()
    await answered(api, 2)
    expect(bodies(api)).toEqual([
      { variants: [{ id: SMALL.id, priceMinor: 2150 }] },
      { variants: [{ id: SMALL.id, weightGrams: 750 }] },
    ])
    expect(stored(api).variants[0]).toMatchObject({ priceMinor: 3300, weightGrams: 750 })
  })

  // Kills: edits cleared because their text equals what was saved, or cleared for whichever product is open.
  it('AC-5: the same name typed on another product while the first one’s save is in flight keeps its text and mark when that save answers, and Save sends it to the second product alone', async () => {
    const api = seed()
    const held = holdPatches()
    const shell = await openShell()
    type(nameField(), 'The same new name')
    save()
    await waitFor(() => expect(held.waiting(), 'PATCHes in flight').toBe(1))

    await act(() => shell.router.navigate(`/products/${WOOL.slug}`))
    fireEvent.click(await screen.findByTestId('admin-unsaved-leave'))
    await loaded(WOOL)
    type(nameField(), 'The same new name')
    await held.release()
    await answered(api, 1)

    expect({ name: shownName(), marked: marked() }).toEqual({
      name: 'The same new name',
      marked: true,
    })
    expect(nameField()).toHaveValue('The same new name')
    save()
    await answered(api, 2)
    expect(patches(api)).toEqual([
      { id: LINEN.id, body: { name: 'The same new name' } },
      { id: WOOL.id, body: { name: 'The same new name' } },
    ])
  })
})

describe('Enhance and the edits', () => {
  /** The API with its enhance route answering `suggestion`; the bodies it was sent. */
  function serveEnhance(suggestion: string) {
    const api = seed()
    const answer = globalThis.fetch
    const asked: unknown[] = []
    vi.stubGlobal('fetch', async (input: string | URL | Request, init: RequestInit = {}) => {
      if (!String(input instanceof Request ? input.url : input).endsWith('/enhance')) {
        return answer(input, init)
      }
      asked.push(JSON.parse(String(init.body)))
      return new Response(JSON.stringify({ data: { suggestion, warnings: [] } }), { status: 200 })
    })
    return { api, asked }
  }

  const askFor = (button: string) =>
    fireEvent.click(
      screen.getByTestId(`admin-product-ai-enrich-${button}`).querySelector('button')!,
    )

  // Kills: one button's Apply going round the edits, so its text is neither marked nor sent.
  it('AC-8: for each of the three buttons, Apply marks the page and Save sends that field alone, with the suggestion', async () => {
    const buttons = [
      { button: 'description', tab: 'General', field: 'description' },
      { button: 'title', tab: 'SEO', field: 'seoTitle' },
      { button: 'seoDescription', tab: 'SEO', field: 'seoDescription' },
    ] as const
    const seen: Record<string, unknown> = {}
    for (const { button, tab, field } of buttons) {
      const { api } = serveEnhance(`Suggested ${field}`)
      await openPage()
      openTab(tab)
      askFor(button)
      const apply = await screen.findByRole('button', { name: 'Apply' })
      const before = marked()
      fireEvent.click(apply)
      const after = marked()
      save()
      await answered(api, 1)
      seen[field] = { before, after, sent: bodies(api) }
      cleanup()
    }
    expect(seen).toEqual(
      Object.fromEntries(
        buttons.map(({ field }) => [
          field,
          { before: false, after: true, sent: [{ [field]: `Suggested ${field}` }] },
        ]),
      ),
    )
  })

  // Kills: Enhance reading a form frozen at the first edit.
  it('AC-8: with the name typed and the description changed elsewhere and received, Enhance is sent the typed name and the newest description', async () => {
    const { api, asked } = serveEnhance('A shirt.')
    const { queryClient } = await openPage()
    type(nameField(), 'Linen Shirt, typed here')
    changeElsewhere(api, () => ({ description: 'Described elsewhere.' }))
    await receive(queryClient)
    askFor('description')
    await waitFor(() => expect(asked.length).toBe(1))
    expect(asked).toEqual([
      {
        field: 'description',
        context: {
          name: 'Linen Shirt, typed here',
          description: stored(api).description,
          shortDescription: LINEN.shortDescription,
        },
      },
    ])
  })
})

describe('a price or a weight that cannot be read', () => {
  // Kills: the text dropped with no mark and no prompt; a price nobody could read sent, or the stored one written back.
  it('AC-12: a pasted 1,250.00 or a weight of abc is marked and holds a reload while it is in the box; leaving the box shows the stored value with no mark, so g o does not ask; Save sends nothing, and with a name typed as well sends the name alone', async () => {
    const user = userEvent.setup()
    const legs = [
      { field: 'price', text: '1,250.00', shown: '15.00' },
      { field: 'weight', text: 'abc', shown: String(SMALL.weightGrams) },
    ] as const
    for (const { field, text, shown } of legs) {
      const api = seed()
      const shell = await openShell()
      const pasteOver = async () => {
        await user.click(screen.getByTestId('admin-product-tab-variants'))
        await user.tripleClick(
          await screen.findByTestId(`admin-product-variant-${field}-${SMALL.id}`),
        )
        await user.paste(text)
        expect(variantField(SMALL, field), `${field}: as pasted`).toHaveValue(text)
      }

      await pasteOver()
      expect({ marked: marked(), held: unloadPrevented() }, field).toEqual({
        marked: true,
        held: true,
      })
      await user.click(saveButton())
      expect({ marked: marked(), held: unloadPrevented() }, `${field}: once left`).toEqual({
        marked: false,
        held: false,
      })
      expect(variantField(SMALL, field), `${field}: once left`).toHaveValue(shown)

      await pasteOver()
      openTab('General')
      type(nameField(), 'Linen Shirt, typed here')
      await user.click(saveButton())
      await waitFor(() => expect(marked(), `${field}: the mark after the name’s Save`).toBe(false))
      // The first Save would show here as a request before this one.
      expect(bodies(api), field).toEqual([{ name: 'Linen Shirt, typed here' }])
      expect(stored(api).variants, `${field}: the stored variants`).toEqual(LINEN.variants)

      await pasteOver()
      act(() => saveButton().focus())
      await user.keyboard('go')
      await waitFor(() => expect(dialog() !== null || shell.path() === '/orders').toBe(true))
      expect({ asked: dialog() !== null, path: shell.path() }, `${field}: g o`).toEqual({
        asked: false,
        path: '/orders',
      })
      cleanup()
    }
  })

  /** Selects the variant's box and types `keys` there, one key at a time, as a merchant does. */
  async function typeKeys(
    user: ReturnType<typeof userEvent.setup>,
    field: 'price' | 'weight',
    keys: string,
  ) {
    await user.click(variantField(SMALL, field))
    await user.keyboard(keys)
  }
  const erase = '{Backspace>6/}'

  // Kills: a value read on the way to the final text (the 1 of 15.00 erased, the 1 of 1,200.00) sent as the price.
  it('a price erased, or a price or weight typed key by key into something unreadable, sends nothing for it; a readable one, and an emptied weight, are sent', async () => {
    const user = userEvent.setup()
    const legs = [
      { field: 'price', keys: erase, sent: undefined, shown: '15.00' },
      { field: 'price', keys: `${erase}1,200.00`, sent: undefined, shown: '15.00' },
      { field: 'price', keys: `${erase}1200.00`, sent: { priceMinor: 120_000 }, shown: '1200.00' },
      { field: 'weight', keys: `${erase}1,200`, sent: undefined, shown: '300' },
      { field: 'weight', keys: erase, sent: { weightGrams: null }, shown: '' },
    ] as const
    for (const { field, keys, sent, shown } of legs) {
      const api = seed()
      await openPage()
      type(nameField(), 'Linen Shirt, typed here')
      openTab('Variants')
      await typeKeys(user, field, keys)
      await user.click(saveButton())
      await answered(api, 1)
      expect(bodies(api), `${field} ${keys}`).toEqual([
        {
          name: 'Linen Shirt, typed here',
          ...(sent && { variants: [{ id: SMALL.id, ...sent }] }),
        },
      ])
      expect(variantField(SMALL, field), `${field} ${keys}`).toHaveValue(shown)
      expect(marked(), `${field} ${keys}: the mark`).toBe(false)
      cleanup()
    }
  })

  // Kills: going back to the stored price past an edit not yet saved, or to the price as it was when the typing began.
  it('a price erased goes back to the unsaved price typed before it, and with none to the stored price as it is now', async () => {
    const user = userEvent.setup()
    const api = seed()
    const { queryClient } = await openPage()
    openTab('Variants')
    await typeKeys(user, 'price', erase)
    changeElsewhere(api, (p) => ({
      variants: p.variants.map((v) => ({ ...v, priceMinor: v.priceMinor + 700 })),
    }))
    await receive(queryClient)
    expect(variantField(SMALL, 'price'), 'while typing').toHaveValue('')
    await user.tab()
    expect(variantField(SMALL, 'price'), 'with no edit before').toHaveValue('22.00')
    expect(marked(), 'with no edit before').toBe(false)

    await typeKeys(user, 'price', `${erase}21.50`)
    await user.tab()
    await typeKeys(user, 'price', erase)
    await user.tab()
    expect(variantField(SMALL, 'price'), 'over an unsaved edit').toHaveValue('21.50')
    expect(marked(), 'over an unsaved edit').toBe(true)
    await user.click(saveButton())
    await answered(api, 1)
    expect(bodies(api)).toEqual([{ variants: [{ id: SMALL.id, priceMinor: 2150 }] }])
  })

  // Kills: Save clearing the mark over a box that still shows the text it did not send. A touch screen can press Save
  // with the cursor left in the box, as this click without a focus change does.
  it('Save pressed with the cursor still in an erased price sends the name alone and the box shows the stored price', async () => {
    const user = userEvent.setup()
    const api = seed()
    await openPage()
    type(nameField(), 'Linen Shirt, typed here')
    openTab('Variants')
    await typeKeys(user, 'price', erase)
    expect(variantField(SMALL, 'price')).toHaveFocus()
    save()
    await answered(api, 1)
    expect(bodies(api)).toEqual([{ name: 'Linen Shirt, typed here' }])
    expect(variantField(SMALL, 'price')).toHaveValue('15.00')
    expect(marked()).toBe(false)
  })

  // Kills: a tab change that takes the box away before it is left, so the next typing drops the price read in it, or
  // the mark stays over text already dropped.
  it('a price typed is kept when a tab is opened with the cursor still in the box, and unreadable text there leaves no mark', async () => {
    const user = userEvent.setup()
    const api = seed()
    await openPage()
    openTab('Variants')
    await typeKeys(user, 'price', `${erase}1,200.00`)
    openTab('General')
    openTab('Variants')
    expect(variantField(SMALL, 'price')).toHaveValue('15.00')
    expect(marked()).toBe(false)

    await typeKeys(user, 'price', `${erase}30.00`)
    openTab('General')
    openTab('Variants')
    await user.click(variantField(LARGE, 'weight'))
    await user.keyboard(`${erase}450`)
    await user.click(saveButton())
    await answered(api, 1)
    expect(bodies(api)).toEqual([
      {
        variants: [
          { id: SMALL.id, priceMinor: 3000 },
          { id: LARGE.id, weightGrams: 450 },
        ],
      },
    ])
  })

  // Kills: an erased price bringing back the edit a save has stored since, which then hides and overwrites a newer price.
  it('a price erased while the save of it is in flight goes back to the stored price once that save has answered', async () => {
    const user = userEvent.setup()
    const api = seed()
    const held = holdPatches()
    const { queryClient } = await openPage()
    openTab('Variants')
    await typeKeys(user, 'price', `${erase}21.50`)
    await user.click(saveButton())
    await waitFor(() => expect(held.waiting(), 'PATCHes in flight').toBe(1))
    await typeKeys(user, 'price', erase)
    await held.release()
    await answered(api, 1)
    changeElsewhere(api, (p) => ({
      variants: p.variants.map((v) => ({ ...v, priceMinor: 4000 })),
    }))
    await receive(queryClient)
    await user.tab()
    expect(variantField(SMALL, 'price')).toHaveValue('40.00')
    expect(marked()).toBe(false)
  })
})

// The property's model: a product as one flat record, a key per field the page edits and one per variant and field, so
// "the copy under the edits" is a spread and "what Save sends" is the edits' keys.

const TEXTS = [
  'name',
  'description',
  'shortDescription',
  'brand',
  'seoTitle',
  'seoDescription',
] as const
const VARIANT_KEYS = [0, 1].flatMap((i) =>
  (['priceMinor', 'gtin', 'weightGrams'] as const).map((f) => `${i as 0 | 1}.${f}` as const),
)
const KEYS = [
  ...TEXTS,
  'taxCode',
  'status',
  'type',
  'categoryIds',
  'media',
  ...VARIANT_KEYS,
] as const
type Key = (typeof KEYS)[number]
type Flat = Partial<Record<Key, unknown>>
type VariantKey = (typeof VARIANT_KEYS)[number]

const isVariantKey = (key: Key): key is VariantKey =>
  (VARIANT_KEYS as readonly string[]).includes(key)
const split = (key: VariantKey) => {
  const [i, field] = key.split('.') as ['0' | '1', 'priceMinor' | 'gtin' | 'weightGrams']
  return { of: LINEN.variants[Number(i)]!, field }
}

const flat = (p: ProductSnapshot): Flat =>
  Object.fromEntries(
    KEYS.map((key) => {
      if (!isVariantKey(key)) return [key, p[key]]
      const { of, field } = split(key)
      return [key, p.variants.find((v) => v.id === of.id)![field]]
    }),
  )

/** `edits` as the body that carries them: an entry per edited variant, with its edited fields. */
function bodyOf(edits: Flat): Record<string, unknown> {
  const body: Record<string, unknown> = {}
  const entries = new Map<string, Record<string, unknown>>()
  for (const [key, value] of Object.entries(edits) as Array<[Key, unknown]>) {
    if (!isVariantKey(key)) body[key] = value
    else {
      const { of, field } = split(key)
      entries.set(of.id, { id: of.id, ...entries.get(of.id), [field]: value })
    }
  }
  return entries.size > 0 ? { ...body, variants: [...entries.values()] } : body
}

/** `p` with `edits` written over it. */
function over(p: ProductSnapshot, edits: Flat): ProductSnapshot {
  const { variants = [], ...fields } = bodyOf(edits) as {
    variants?: Array<{ id: string }>
  }
  return {
    ...p,
    ...fields,
    variants: p.variants.map((v) => ({ ...v, ...variants.find((e) => e.id === v.id) })),
  }
}

/** The order of a product's categories and of the entries of a body says nothing. */
const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id)
function unordered<T extends object>(value: T): T {
  const { categoryIds, variants } = value as { categoryIds?: string[]; variants?: Variant[] }
  return {
    ...value,
    ...(categoryIds && { categoryIds: [...categoryIds].sort() }),
    ...(variants && { variants: [...variants].sort(byId) }),
  }
}

type Media = ProductSnapshot['media']

/** The value step `n` gives `key`, from the one it holds. `pick` 0 empties what can be emptied. */
function nextValue(who: string, key: Key, current: unknown, pick: number, n: number): unknown {
  if (key === 'name') return `${who} name ${n}`
  if (key === 'taxCode') return pick === 0 ? null : `${who}-code-${n}`
  if (key === 'status') return (['draft', 'active', 'archived'] as const)[pick % 3]
  if (key === 'type') return (['simple', 'variable'] as const)[pick % 2]
  if (key === 'categoryIds') {
    const ids = current as string[]
    const { id } = CATEGORIES[pick % CATEGORIES.length]!
    return ids.includes(id) ? ids.filter((other) => other !== id) : [...ids, id]
  }
  if (key === 'media') {
    const media = current as Media
    // Here an alt text is typed; elsewhere an image is added, or the first one removed.
    if (who === 'here') {
      return media.map((m, i) =>
        i === pick % media.length ? { ...m, altText: `here alt ${n}` } : m,
      )
    }
    if (pick === 0) return media.slice(1).map((m, position) => ({ ...m, position }))
    return [...media, image(`elsewhere-${n}`, media.length)]
  }
  if (isVariantKey(key)) {
    const { field } = split(key)
    if (field === 'priceMinor') return 10_000 + 100 * n + pick
    if (pick === 0) return null
    return field === 'gtin' ? GTINS[pick % GTINS.length] : 1000 + n
  }
  return pick === 0 ? '' : `${who} ${key} ${n}`
}

const TAB: Partial<Record<Key, Tab>> = { media: 'Media', seoTitle: 'SEO', seoDescription: 'SEO' }
const FIELD: Partial<Record<Key, () => HTMLElement>> = {
  name: nameField,
  description: descriptionField,
  shortDescription: shortField,
  brand: brandField,
  taxCode: taxCodeField,
  seoTitle: seoTitleField,
  seoDescription: seoDescriptionField,
}

/** Makes the edit on the page that turns `from`, the value shown, into `to`. */
function editOnPage(key: Key, from: unknown, to: unknown) {
  if (key === 'status' || key === 'type') {
    const label = String(to)
    choose(
      key === 'status' ? statusSelect() : typeSelect(),
      label[0]!.toUpperCase() + label.slice(1),
    )
  } else if (key === 'categoryIds') {
    const [before, after] = [from as string[], to as string[]]
    fireEvent.click(
      categoryBox(CATEGORIES.find((c) => before.includes(c.id) !== after.includes(c.id))!.id),
    )
  } else if (key === 'media') {
    openTab('Media')
    const at = (to as Media).findIndex((m, i) => m.altText !== (from as Media)[i]!.altText)
    retypeAlt((from as Media)[at]!.altText, (to as Media)[at]!.altText)
  } else if (isVariantKey(key)) {
    openTab('Variants')
    const { of, field } = split(key)
    const name = ({ priceMinor: 'price', gtin: 'gtin', weightGrams: 'weight' } as const)[field]
    type(
      variantField(of, name),
      field === 'priceMinor' ? (Number(to) / 100).toFixed(2) : String(to ?? ''),
    )
    fireEvent.blur(variantField(of, name))
  } else {
    openTab(TAB[key] ?? 'General')
    type(FIELD[key]!(), String(to ?? ''))
  }
}

type Step =
  | { do: 'edit' | 'elsewhere'; key: Key; pick: number }
  | { do: 'metadata' }
  | { do: 'receive' }

describe('any mix of edits here, changes elsewhere and copies received', () => {
  const pick = fc.nat(3)
  const key = fc.constantFrom(...KEYS)
  const edit = fc.record({ do: fc.constant('edit' as const), key, pick })
  const step: fc.Arbitrary<Step> = fc.oneof(
    { weight: 4, arbitrary: edit },
    { weight: 4, arbitrary: fc.record({ do: fc.constant('elsewhere' as const), key, pick }) },
    { weight: 1, arbitrary: fc.constant<Step>({ do: 'metadata' }) },
    { weight: 2, arbitrary: fc.constant<Step>({ do: 'receive' }) },
  )
  const everywhere: Step[] = [
    ...KEYS.map((k): Step => ({ do: 'elsewhere', key: k, pick: 2 })),
    { do: 'metadata' },
  ]
  // Every field edited under two rounds of changes elsewhere, the first received with an edit already made and the
  // second not received.
  const everyField: Step[] = [
    { do: 'edit', key: 'name', pick: 1 },
    ...everywhere,
    { do: 'receive' },
    ...KEYS.map((k): Step => ({ do: 'edit', key: k, pick: 1 })),
    ...everywhere,
  ]
  // One field edited while every field changed elsewhere, unknown to the page.
  const oneField: Step[] = [{ do: 'edit', key: '1.gtin', pick: 2 }, ...everywhere]

  // Kills: any one field, list or variant still sent from the copy the page holds, or any one edit missed.
  it('AC-2: property: one Save leaves the stored product as changed elsewhere with this merchant’s last edits over it, and its body names only what was edited here', async () => {
    let reached = new Set<Key>()
    await fc.assert(
      fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 10 }), async (steps) => {
        const api = seed()
        const { queryClient } = await openPage()
        try {
          let copy = flat(LINEN)
          const edits: Flat = {}
          for (const [n, s] of steps.entries()) {
            if (s.do === 'receive') {
              await receive(queryClient)
              copy = flat(stored(api))
            } else if (s.do === 'metadata') {
              changeElsewhere(api, () => ({ metadata: { changedElsewhereAt: n } }))
            } else if (s.do === 'elsewhere') {
              const now = flat(stored(api))
              const value = nextValue('elsewhere', s.key, now[s.key], s.pick, n)
              changeElsewhere(api, (p) => over(p, { [s.key]: value }))
            } else {
              const shown = { ...copy, ...edits }[s.key]
              const value = nextValue('here', s.key, shown, s.pick, n)
              // The value already shown is no edit: a field put to what it holds does not change.
              if (JSON.stringify(value) === JSON.stringify(shown)) continue
              if ((value ?? '') === '' && (shown ?? '') === '') continue
              editOnPage(s.key, shown, value)
              edits[s.key] = value
            }
          }
          fc.pre(Object.keys(edits).length > 0)
          const elsewhere = stored(api)

          save()
          await answered(api, 1)

          expect(bodies(api).map((b) => unordered(b as object))).toEqual([unordered(bodyOf(edits))])
          expect(unordered(stored(api))).toEqual(unordered(over(elsewhere, edits)))
          reached = new Set([...reached, ...(Object.keys(edits) as Key[])])
        } finally {
          cleanup()
        }
      }),
      // Each run renders the page; a failing one is reported as found, not shrunk through more renders.
      { numRuns: 14, endOnFailure: true, examples: [[everyField], [oneField]] },
    )
    expect([...reached].sort(), 'the fields edited in some run').toEqual([...KEYS].sort())
  }, 60_000)
})
