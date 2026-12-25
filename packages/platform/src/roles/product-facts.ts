import type { ProductSnapshot } from '@nymbalhq/types'
import { contentSourceOf, type ContentSource } from './claims.js'

const blank = (s: string) => s.trim() === ''

/**
 * A variant name a merchant gave, which the cart and order pages show: not blank, not the product's own name and not
 * the `Variant <id>` an import gives a variant WooCommerce left unnamed.
 */
const typed = (variant: string, product: string) => {
  const name = variant.trim()
  return name !== '' && name !== product.trim() && !/^Variant \d+$/.test(name)
}

/**
 * The facts sent and checked: contentSourceOf(product), its metadata replaced by
 * { attributes: ['<name>: <value>, <value>', …], categories: names }, its variants those with an option or a typed
 * name. Only an attribute the shop shows (`visible`) or sells by (`variation`) counts. WooCommerce's ids, SKUs,
 * classes, dates, tags and custom fields are left out, so none of them supports a claim.
 */
export function enrichmentSource(
  product: ProductSnapshot,
  categoryNames: readonly string[],
): ContentSource {
  const source = contentSourceOf(product)
  const woo = (product.metadata['woocommerce'] ?? {}) as { attributes?: unknown }
  const attributes = (Array.isArray(woo.attributes) ? woo.attributes : []).flatMap((a: unknown) => {
    if (a === null || typeof a !== 'object') return []
    const { name, options, visible, variation } = a as {
      name?: unknown
      options?: unknown
      visible?: unknown
      variation?: unknown
    }
    if (visible !== true && variation !== true) return []
    const values = (Array.isArray(options) ? options : []).filter(
      (o): o is string => typeof o === 'string' && !blank(o),
    )
    return typeof name === 'string' && values.length > 0 ? [`${name}: ${values.join(', ')}`] : []
  })
  return {
    ...source,
    variants: source.variants
      .map((v) => ({ name: v.name, options: v.options.filter((o) => !blank(o.value)) }))
      .filter((v) => v.options.length > 0 || typed(v.name, product.name)),
    metadata: { attributes, categories: categoryNames.filter((n) => !blank(n)) },
  }
}

const listed = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []

/** Whether the source holds anything to write from: a name, a category or a variant name alone is nothing. */
export function hasSource(source: ContentSource): boolean {
  return (
    !blank(source.description) ||
    !blank(source.shortDescription) ||
    source.variants.some((v) => v.options.some((o) => !blank(o.value))) ||
    listed(source.metadata['attributes']).length > 0
  )
}

/** The user turn: one fact per line, blank ones left out. */
export function enrichmentRequest(source: ContentSource): string {
  const attributes = listed(source.metadata['attributes'])
  const categories = listed(source.metadata['categories'])
  return [
    `Name: ${source.name}`,
    ...(blank(source.description) ? [] : [`Description: ${source.description}`]),
    ...(blank(source.shortDescription) ? [] : [`Short description: ${source.shortDescription}`]),
    ...(source.variants.length === 0
      ? []
      : [
          'Variants:',
          ...source.variants.map(
            (v) =>
              `- ${v.name}${v.options.length === 0 ? '' : ` (${v.options.map((o) => `${o.name}: ${o.value}`).join(', ')})`}`,
          ),
        ]),
    ...(attributes.length === 0 ? [] : ['Attributes:', ...attributes.map((a) => `- ${a}`)]),
    ...(categories.length === 0 ? [] : [`Categories: ${categories.join(', ')}`]),
  ].join('\n')
}
