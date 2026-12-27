import { describe, it, expect, beforeEach } from 'vitest'
import { setupMockClient } from '../testing/index.js'
import type { NymbalClient } from '@nymbalhq/sdk'

// The element is a Lit element that renders in an open shadow root, so its internals are read through `shadowRoot`,
// once its render has settled (`updateComplete`).

let client: NymbalClient

beforeEach(() => {
  client = setupMockClient()
})

function shadow(el: Element): ShadowRoot {
  const root = el.shadowRoot
  if (root === null) throw new Error(`<${el.localName}> has no open shadow root`)
  return root
}

async function settled(el: Element): Promise<void> {
  await (el as Element & { updateComplete?: Promise<unknown> }).updateComplete
}

async function createElement(attrs: Record<string, string> = {}): Promise<HTMLElement> {
  const el = document.createElement('nymbal-add-to-cart')
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v)
  document.body.appendChild(el)
  await settled(el)
  return el
}

describe('nymbal-add-to-cart', () => {
  it('the button is enabled exactly while a variant-id is set', async () => {
    const el = await createElement()
    const disabled = () => (shadow(el).querySelector('button') as HTMLButtonElement).disabled
    const seen = [disabled()]
    el.setAttribute('variant-id', 'var-1')
    await settled(el)
    seen.push(disabled())
    el.removeAttribute('variant-id')
    await settled(el)
    seen.push(disabled())
    expect(seen).toEqual([true, false, true])
  })

  it('with a variant, the button is disabled exactly while the cart is loading', async () => {
    const cart = client.cart as unknown as {
      setState(p: object): void
      getState(): { loading: boolean }
    }
    for (const loading of [true, false]) {
      // Set before the element exists, so its first render reads it.
      cart.setState({ loading })
      const el = await createElement({ 'variant-id': 'var-1' })
      const button = shadow(el).querySelector('button') as HTMLButtonElement
      expect(button.disabled).toBe(cart.getState().loading)
      el.remove()
    }
  })
})
