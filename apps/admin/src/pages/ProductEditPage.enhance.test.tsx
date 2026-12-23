import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { ProductSnapshot } from '@nymbalhq/types'
import { fakeShellApi, renderAdminShell, type Shell } from '@/tests/admin-shell'
import { polyfillRadix } from '@/tests/order-page'

// Enhance with AI on the product page, against a fake admin API (fetch stubbed): each of the page's three buttons
// sends the form's texts as they are now, and what one product's button was answered is never shown on another's page.

const AT = '2026-12-01T10:00:00.000Z'
const BUTTONS = ['description', 'title', 'seoDescription'] as const
type Field = (typeof BUTTONS)[number]

function product(id: string, slug: string, name: string): ProductSnapshot {
  return {
    id,
    slug,
    name,
    description: `${name}, as stored.`,
    shortDescription: 'Short, as stored.',
    status: 'active',
    type: 'simple',
    seoTitle: '',
    seoDescription: '',
    media: [],
    metadata: {},
    categoryIds: [],
    createdAt: AT,
    updatedAt: AT,
    variants: [],
  }
}

const LINEN = product('prod-a', 'linen-shirt', 'Linen Shirt')
const WOOL = product('prod-b', 'wool-scarf', 'Wool Scarf')

interface Enhanced {
  suggestion: string
  warnings: string[]
}

/** The shell's fake API, its enhance route answering what `answer` resolves to; what each enhance POST carried. */
function serve(answer: () => Promise<Enhanced> | Enhanced) {
  fakeShellApi({ products: [structuredClone(LINEN), structuredClone(WOOL)] })
  const shellFetch = globalThis.fetch
  const posted: Array<{ path: string; body: unknown }> = []
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input), 'http://localhost/')
    if (!url.pathname.endsWith('/enhance')) return shellFetch(input, init)
    posted.push({ path: url.pathname, body: JSON.parse(String(init?.body)) })
    return new Response(JSON.stringify({ data: await answer() }), { status: 200 })
  })
  return posted
}

const nameField = () => screen.getByTestId('admin-product-name')

/** Moves to `to` in place, as the palette does, and waits for its name in the header. */
async function moveTo(shell: Shell, to: ProductSnapshot) {
  await act(() => shell.router.navigate(`/products/${to.slug}`))
  await screen.findByRole('heading', { level: 1, name: to.name }, { timeout: 5000 })
}

/** Opens the tab `field`'s button is on. */
const openTab = (user: ReturnType<typeof userEvent.setup>, field: Field) =>
  user.click(screen.getByRole('tab', { name: field === 'description' ? 'General' : 'SEO' }))

const enhanceButton = (field: Field) =>
  screen.getByTestId(`admin-product-ai-enrich-${field}`).querySelector<HTMLButtonElement>('button')!

beforeAll(polyfillRadix)

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('AC-11: the page’s three buttons send what the form holds', () => {
  it('AC-11: with the name and short description edited and the description emptied, all unsaved, each button posts those three texts, the empty one as an empty string', async () => {
    const posted = serve(() => ({ suggestion: 'A shirt.', warnings: [] }))
    const user = userEvent.setup()
    renderAdminShell(`/products/${LINEN.slug}`, { productPage: true })
    await waitFor(() => expect(nameField()).toHaveValue(LINEN.name), { timeout: 5000 })

    const type = (field: HTMLElement, value: string) =>
      fireEvent.change(field, { target: { value } })
    type(nameField(), 'Linen Shirt, typed')
    type(screen.getByPlaceholderText('Describe this product...'), '')
    type(screen.getByPlaceholderText('Brief one-line description...'), 'Short, typed.')
    for (const [i, field] of BUTTONS.entries()) {
      await openTab(user, field)
      await user.click(enhanceButton(field))
      await waitFor(() => expect(posted.length).toBe(i + 1))
    }

    expect(posted).toEqual(
      BUTTONS.map((field) => ({
        path: `/api/admin/products/${LINEN.id}/enhance`,
        body: {
          field,
          context: {
            name: 'Linen Shirt, typed',
            description: '',
            shortDescription: 'Short, typed.',
          },
        },
      })),
    )
  })
})

describe('AC-10: a suggestion belongs to one product', () => {
  const FLAGGED: Enhanced = {
    suggestion: 'Handmade for the linen shirt.',
    warnings: ["Not in this product's details: handmade. Check it is true before you apply it."],
  }

  /** What the page shows of an enhance answer, and whether `field`'s button can be clicked. */
  const shown = (field: Field) => ({
    suggestion: screen.queryByText(FLAGGED.suggestion) !== null,
    warnings: screen.queryByTestId(`admin-product-ai-enrich-${field}-warnings`) !== null,
    busy: enhanceButton(field).disabled,
  })
  const NOTHING = { suggestion: false, warnings: false, busy: false }

  /** The linen shirt's page, the scarf's already read, so moving to it replaces nothing but the product. */
  async function openLinen(user: ReturnType<typeof userEvent.setup>, field: Field) {
    const shell = renderAdminShell(`/products/${WOOL.slug}`, { productPage: true })
    await waitFor(() => expect(nameField()).toHaveValue(WOOL.name), { timeout: 5000 })
    await moveTo(shell, LINEN)
    await openTab(user, field)
    return shell
  }

  it('AC-10: for each button, moving to another product leaves the first one’s suggestion and warnings behind', async () => {
    for (const field of BUTTONS) {
      cleanup()
      serve(() => FLAGGED)
      const user = userEvent.setup()
      const shell = await openLinen(user, field)
      await user.click(enhanceButton(field))
      await screen.findByText(FLAGGED.suggestion)

      await moveTo(shell, WOOL)
      await openTab(user, field)

      expect(shown(field), field).toEqual(NOTHING)
    }
  })

  it('AC-10: for each button, an answer still in flight when the merchant moves to another product is not shown there', async () => {
    for (const field of BUTTONS) {
      cleanup()
      let release: () => void = () => undefined
      const held = new Promise<Enhanced>((resolve) => {
        release = () => resolve(FLAGGED)
      })
      const posted = serve(() => held)
      const user = userEvent.setup()
      const shell = await openLinen(user, field)
      await user.click(enhanceButton(field))
      await waitFor(() => expect(posted.length).toBe(1))
      await moveTo(shell, WOOL)
      await openTab(user, field)

      release()
      await waitFor(() => expect(shell.queryClient.isMutating()).toBe(0))
      // One more turn of the event loop: the query client tells its observers of the answer on a timer of its own.
      await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)))

      expect(shown(field), field).toEqual(NOTHING)
    }
  })
})
