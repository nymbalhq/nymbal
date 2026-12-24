import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent, { type UserEvent } from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { ProductSnapshot } from '@nymbalhq/types'
import { fakeShellApi, holdPatches, renderAdminShell, type ShellApi } from '@/tests/admin-shell'
import { polyfillRadix } from '@/tests/order-page'

// A price or weight that cannot be read keeps the value before it, and the page says so in one announced line by its
// save error: once the box is left or Save is pressed, until that box is typed in again or its row goes.

const AT = '2026-12-10T10:00:00.000Z'

function product(id: string, name: string, variants: number): ProductSnapshot {
  return {
    id,
    slug: id,
    name,
    description: '',
    shortDescription: '',
    status: 'active',
    type: 'simple',
    seoTitle: '',
    seoDescription: '',
    media: [],
    metadata: {},
    categoryIds: [],
    createdAt: AT,
    updatedAt: AT,
    variants: Array.from({ length: variants }, (_, i) => ({
      id: `${id}-${i}`,
      productId: id,
      sku: `SKU-${i}`,
      name: `Size ${i}`,
      priceMinor: 2500 + 1000 * i,
      compareAtPriceMinor: null,
      weightGrams: 300 + i,
      dimensions: null,
      stock: 5,
      lowStockThreshold: 2,
      options: [],
      status: 'active',
      createdAt: AT,
      updatedAt: AT,
    })),
  }
}

const MUG = product('mug', 'Mug', 1)
const SHIRT = product('shirt', 'Shirt', 2)
const GROUPED = '"1,200.00" is not a price, so 25.00 was kept. Type 1200.00.'

const seed = () => fakeShellApi({ products: [MUG, SHIRT].map((p) => structuredClone(p)) })

/** What the page's live regions say, one entry per line. */
const said = () =>
  screen
    .queryAllByRole('status')
    .flatMap((el) =>
      el.children.length > 0
        ? Array.from(el.children, (line) => line.textContent)
        : [el.textContent],
    )
    .filter((text) => text !== '')
/** The value the line says was kept. */
const keptValue = () => /so (\S+) was kept/.exec(said().join())?.[1]
const boxes = (field: 'price' | 'weight') =>
  screen.getAllByTestId(new RegExp(`^admin-product-variant-${field}-`))
const saveButton = () => screen.getByTestId('admin-product-save')
const sent = (api: ShellApi) =>
  api.requests
    .filter((r) => r.method !== 'GET' && r.path.startsWith('/api/admin/products'))
    .map((r) => r.body)

/** Opens a page's Variants tab, its product and the store currency read. */
async function openVariants(user: UserEvent, path: string) {
  const shell = renderAdminShell(path, { productPage: true })
  await user.click(
    await screen.findByTestId('admin-product-tab-variants', undefined, { timeout: 5000 }),
  )
  if (path !== '/products/new') {
    await screen.findAllByTestId(/^admin-product-variant-price-/, undefined, { timeout: 5000 })
  }
  return shell
}

/** Selects a box's text and types over it, one key at a time; the cursor stays in the box. */
async function typeOver(user: UserEvent, box: HTMLElement, text: string) {
  await user.tripleClick(box)
  await user.keyboard(`{Backspace}${text}`)
}

beforeAll(polyfillRadix)

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('a typed price or weight that was not used is said', () => {
  // Kills: silence over a dropped price; the line shown while the merchant is still typing, or dropped by typing in
  // another box, or left over what they type next in its own; a line for an emptied price, which visibly comes back.
  it('says so once the box is left, not before, and until that box is typed in again; an emptied price says nothing', async () => {
    const user = userEvent.setup()
    seed()
    await openVariants(user, '/products/mug')

    await typeOver(user, boxes('price')[0]!, '1,200.00')
    expect(said(), 'while typing').toEqual([])
    await user.tab()
    expect(said(), 'once left').toEqual([GROUPED])
    await user.click(boxes('weight')[0]!)
    await user.keyboard('5')
    expect(said(), 'at a key in another box').toEqual([GROUPED])
    await user.tab()
    expect(said(), 'that box left').toEqual([GROUPED])

    await typeOver(user, boxes('price')[0]!, '')
    expect(said(), 'at typing in its own box').toEqual([])
    await user.tab()
    expect(boxes('price')[0]).toHaveValue('25.00')
    expect(said(), 'an emptied price').toEqual([])
  })

  // Kills: a tab opened from the box, which takes it away without a blur, dropping the text in silence.
  it('says so when a tab is opened with the cursor still in the box', async () => {
    const user = userEvent.setup()
    seed()
    await openVariants(user, '/products/mug')
    await typeOver(user, boxes('price')[0]!, '1,200.00')
    fireEvent.mouseDown(screen.getByRole('tab', { name: 'General' }), { button: 0 })
    expect(screen.queryAllByTestId(/^admin-product-variant-price-/)).toEqual([])
    expect(said()).toEqual([GROUPED])
  })

  // Kills: Save held back by the line, or clearing it; a touch screen's Save, which leaves the cursor in the box (a
  // click with no focus change), saying nothing.
  it('Save pressed with the cursor in the box says so and still sends the other edits', async () => {
    const user = userEvent.setup()
    const api = seed()
    await openVariants(user, '/products/mug')
    await typeOver(user, boxes('weight')[0]!, '450')
    await typeOver(user, boxes('price')[0]!, '1,200.00')
    expect(boxes('price')[0]).toHaveFocus()
    fireEvent.click(saveButton())
    expect(said(), 'at the press').toEqual([GROUPED])
    await waitFor(() =>
      expect(sent(api)).toEqual([{ variants: [{ id: 'mug-0', weightGrams: 450 }] }]),
    )
    await waitFor(() => expect(saveButton()).toBeEnabled())
    expect(said(), 'after the answer').toEqual([GROUPED])
  })

  // Kills: a line that leaves the merchant to guess which of several rows it means, or an earlier box's line dropped
  // by a later one.
  it('with more than one variant it names the one, and each box left is said', async () => {
    const user = userEvent.setup()
    seed()
    await openVariants(user, '/products/shirt')
    await typeOver(user, boxes('price')[0]!, '1,200.00')
    await user.tab()
    expect(said()).toEqual([`Size 0: ${GROUPED}`])
    expect(keptValue(), 'the price the box shows').toBe(
      (boxes('price')[0] as HTMLInputElement).value,
    )
    await typeOver(user, boxes('weight')[1]!, '1.5')
    await user.tab()
    expect(said()).toEqual([
      `Size 0: ${GROUPED}`,
      'Size 1: "1.5" is not a weight in whole grams, 0 to 1000000, so 301 was kept.',
    ])
  })

  // Kills: the stored price named as the one kept, when an unsaved price typed before it is what the box shows and Save
  // sends.
  it('over an unsaved price, the price it says was kept is the one the box shows', async () => {
    const user = userEvent.setup()
    seed()
    await openVariants(user, '/products/mug')
    await typeOver(user, boxes('price')[0]!, '30')
    await user.tab()
    await typeOver(user, boxes('price')[0]!, 'abc')
    await user.tab()
    expect(said()).toEqual(['"abc" is not a price, so 30.00 was kept.'])
    expect(keptValue()).toBe((boxes('price')[0] as HTMLInputElement).value)
  })

  // Kills: a line carried to a product it does not speak of.
  it('goes when the page moves to another product', async () => {
    const user = userEvent.setup()
    seed()
    const shell = await openVariants(user, '/products/mug')
    await typeOver(user, boxes('price')[0]!, '1,200.00')
    await user.tab()
    expect(said()).toEqual([GROUPED])
    await shell.router.navigate('/products/shirt')
    await waitFor(() => expect(screen.getByTestId('admin-product-name')).toHaveValue('Shirt'))
    expect(said()).toEqual([])
  })
})

describe('on a new product', () => {
  // Kills: a product created at 0.00 with nothing said, by a press that leaves the cursor in the box or not; the line
  // dropped by the move to the new product's page, whose first tab shows no price.
  it.each([
    ['the cursor still in the box', () => fireEvent.click(saveButton())],
    ['the box left by the press', (user: UserEvent) => user.click(saveButton())],
  ])(
    'Create with %s says 0.00 was kept, and still does on the new product’s page',
    async (_, press) => {
      const user = userEvent.setup()
      const api = seed()
      const shell = await openVariants(user, '/products/new')
      await user.click(screen.getByRole('tab', { name: 'General' }))
      await user.type(screen.getByTestId('admin-product-name'), 'Teapot')
      await user.click(screen.getByTestId('admin-product-tab-variants'))
      await user.click(await screen.findByRole('button', { name: /Add Variant/ }))
      await typeOver(user, boxes('price')[0]!, '1,200.00')
      // Held, so the new product's page, which says nothing while it loads, is not reached before the look.
      const create = holdPatches('POST')
      await press(user)

      const line = '"1,200.00" is not a price, so 0.00 was kept. Type 1200.00.'
      expect(said(), 'at the press').toEqual([line])
      await create.release()
      await waitFor(() => expect(shell.path()).toBe('/products/teapot-2'))
      await waitFor(() => expect(screen.getByTestId('admin-product-name')).toHaveValue('Teapot'))
      expect(said(), 'on the new product’s page').toEqual([line])
      expect(sent(api)).toMatchObject([{ name: 'Teapot', variants: [{ priceMinor: 0 }] }])
    },
  )

  // Kills: two rows that share the default name, both said as "New Variant".
  it('rows with the same name are told apart by their place', async () => {
    const user = userEvent.setup()
    seed()
    await openVariants(user, '/products/new')
    const add = await screen.findByRole('button', { name: /Add Variant/ })
    await user.click(add)
    await user.click(add)
    await typeOver(user, boxes('price')[1]!, '12,50')
    await user.tab()
    expect(said()).toEqual(['Variant 2: "12,50" is not a price, so 0.00 was kept.'])
  })

  /** A new product named Teapot with `rows` variants, on its Variants tab. */
  async function newProduct(user: UserEvent, rows: number) {
    const shell = await openVariants(user, '/products/new')
    await user.click(screen.getByRole('tab', { name: 'General' }))
    await user.type(screen.getByTestId('admin-product-name'), 'Teapot')
    await user.click(screen.getByTestId('admin-product-tab-variants'))
    const add = await screen.findByRole('button', { name: /Add Variant/ })
    for (let i = 0; i < rows; i++) await user.click(add)
    return shell
  }

  // Kills: the line dropped by typing in the next box, so the product is created at 0.00 with nothing said.
  it('a weight typed after the price still leaves the price said at Create, and on the new product’s page', async () => {
    const user = userEvent.setup()
    const api = seed()
    const shell = await newProduct(user, 1)
    await typeOver(user, boxes('price')[0]!, '1,200.00')
    await typeOver(user, boxes('weight')[0]!, '300')
    const create = holdPatches('POST')
    await user.click(saveButton())

    const line = '"1,200.00" is not a price, so 0.00 was kept. Type 1200.00.'
    expect(said(), 'at the press').toEqual([line])
    await create.release()
    await waitFor(() => expect(shell.path()).toBe('/products/teapot-2'))
    await waitFor(() => expect(screen.getByTestId('admin-product-name')).toHaveValue('Teapot'))
    expect(said(), 'on the new product’s page').toEqual([line])
    expect(sent(api)).toMatchObject([{ variants: [{ priceMinor: 0, weightGrams: 300 }] }])
  })

  // Kills: one line for the page, so only the last of two prices sent at 0.00 is named.
  it('two prices that were not read are both said, each by its row', async () => {
    const user = userEvent.setup()
    const api = seed()
    await newProduct(user, 2)
    await typeOver(user, boxes('price')[0]!, '1,200.00')
    await typeOver(user, boxes('price')[1]!, '1,300.00')
    const create = holdPatches('POST')
    await user.click(saveButton())

    expect(said()).toEqual([
      'Variant 1: "1,200.00" is not a price, so 0.00 was kept. Type 1200.00.',
      'Variant 2: "1,300.00" is not a price, so 0.00 was kept. Type 1300.00.',
    ])
    await create.release()
    await waitFor(() =>
      expect(sent(api)).toMatchObject([{ variants: [{ priceMinor: 0 }, { priceMinor: 0 }] }]),
    )
  })

  // Kills: a line written once, which names the wrong row after one above it goes, outlives its own row, or keeps a
  // name the row no longer has.
  it('the line follows its row as rows are removed, added and renamed, and goes with it', async () => {
    const user = userEvent.setup()
    seed()
    await newProduct(user, 3)
    await typeOver(user, boxes('price')[1]!, '12,50')
    await user.tab()
    const line = '"12,50" is not a price, so 0.00 was kept.'
    expect(said(), 'on the second row').toEqual([`Variant 2: ${line}`])

    const remove = () => screen.getAllByTitle('Remove variant')
    await user.click(remove()[0]!)
    expect(said(), 'the row above removed').toEqual([`Variant 1: ${line}`])
    await user.click(screen.getByRole('button', { name: /Add Variant/ }))
    expect(said(), 'a row added below').toEqual([`Variant 1: ${line}`])
    const name = screen.getAllByPlaceholderText('Variant name')[0]!
    await user.clear(name)
    await user.type(name, 'Large')
    expect(said(), 'its row renamed').toEqual([`Large: ${line}`])
    await user.click(remove()[0]!)
    expect(said(), 'its row removed').toEqual([])
  })
})
