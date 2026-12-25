import { groundedCopy } from '../../packages/importers/tests/integration/support/ai-copy.js'
import type { AiScript } from './ai-stand-in.js'

// A model for an import run by the CLI, where a scripted adapter cannot reach: the AI stand-in's `script`, answering
// each product by the `Name:` line of its request with copy that passes every check the import makes.

export { groundedCopy }

export const importCopyScript: AiScript = (view) => {
  const asked = view.turns.map((t) => t.content).join('\n')
  const name = /^Name: (.*)$/m.exec(asked)?.[1]
  if (name === undefined) throw new Error(`no product name in the request: ${asked.slice(0, 200)}`)
  return { text: JSON.stringify(groundedCopy(name)) }
}

/** A product as WooCommerce lists it, too thinly described to skip and with a fact to write from. */
export function thinProduct(id: number, name: string, slug: string): Record<string, unknown> {
  return {
    id,
    name,
    slug,
    type: 'simple',
    status: 'publish',
    description: `About the ${name}.`,
    short_description: '',
    sku: slug.toUpperCase(),
    price: '12.00',
    regular_price: '12.00',
    sale_price: '',
    on_sale: false,
    date_on_sale_from: null,
    date_on_sale_to: null,
    manage_stock: true,
    stock_quantity: 5,
    stock_status: 'instock',
    backorders: 'no',
    low_stock_amount: null,
    tags: [],
    tax_status: 'taxable',
    tax_class: '',
    shipping_class: '',
    categories: [],
    images: [],
    attributes: [],
    variations: [],
    meta_data: [],
    downloadable: false,
    virtual: false,
    weight: '1',
    dimensions: { length: '20', width: '15', height: '5' },
  }
}
