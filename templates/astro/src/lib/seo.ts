import type { DenormalisedProduct } from '@nymbalhq/sdk'
import type { Category } from '@nymbalhq/types'
import { descriptionText } from '@nymbalhq/web-components/ssr'

export { descriptionText, serializeJsonLd } from '@nymbalhq/web-components/ssr'

/**
 * The product page's <title> and meta description: the product's own SEO title, whole and with no store suffix, and its
 * SEO description, when set; today's strings when either is blank.
 */
export function productHead(
  product: Pick<
    DenormalisedProduct,
    'name' | 'shortDescription' | 'description' | 'seoTitle' | 'seoDescription'
  >,
): { title: string; description: string; absolute: boolean } {
  const absolute = product.seoTitle.trim() !== ''
  return {
    title: absolute ? product.seoTitle : `${product.name} | Nymbal`,
    description:
      product.seoDescription.trim() !== ''
        ? product.seoDescription
        : descriptionText(product.shortDescription || product.description),
    absolute,
  }
}

/**
 * The category page's <title> and meta description: a set SEO title is the whole title, with no store suffix; the
 * description is the first that is not blank of the SEO description, the description and a line of the store's own.
 */
export function categoryHead(
  category: Pick<Category, 'name' | 'description' | 'seoTitle' | 'seoDescription'>,
): { title: string; description: string; absolute: boolean } {
  const absolute = category.seoTitle.trim() !== ''
  return {
    title: absolute ? category.seoTitle : `${category.name} | Nymbal`,
    description:
      [category.seoDescription, category.description].find((text) => text.trim() !== '') ??
      `Browse ${category.name} products.`,
    absolute,
  }
}

/** A buying guide's paragraphs, trimmed: blocks of text between blank lines, a line of spaces counting as blank. */
export function guideParagraphs(guide: string): string[] {
  return guide
    .replace(/\r\n/g, '\n')
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph !== '')
}

export function productJsonLd(product: DenormalisedProduct, baseUrl: string) {
  // The SDK types `media` as unknown: the projection stores either URLs or `{ url }` objects.
  const media: unknown[] = Array.isArray(product.media) ? product.media : []
  const images = media
    .map((m) =>
      typeof m === 'string'
        ? m
        : m && typeof m === 'object' && 'url' in m && typeof m.url === 'string'
          ? m.url
          : null,
    )
    .filter((url): url is string => url !== null)

  const sku = product.variants?.[0]?.sku ?? product.id
  const gtin = product.variants.length === 1 ? product.variants[0]?.gtin : null

  const lowPrice = (product.priceRange?.minMinor ?? product.priceMinor ?? 0) / 100
  const highPrice = (product.priceRange?.maxMinor ?? product.priceMinor ?? 0) / 100

  return {
    '@context': 'https://schema.org',
    '@type': 'Product',
    name: product.name,
    description: descriptionText(product.description),
    image: images,
    sku,
    ...(product.brand.trim() !== '' && { brand: { '@type': 'Brand', name: product.brand } }),
    // One page with several variants is several trade items, so only a single variant's GTIN is stated.
    ...(gtin && { gtin }),
    url: `${baseUrl}/product/${product.slug}`,
    offers: {
      '@type': 'AggregateOffer',
      lowPrice: lowPrice.toFixed(2),
      highPrice: highPrice.toFixed(2),
      priceCurrency: product.currency,
      availability: product.inStock
        ? 'https://schema.org/InStock'
        : 'https://schema.org/OutOfStock',
      offerCount: product.variants?.length ?? 1,
    },
    // None without an approved review: a zero-count aggregateRating is invalid structured data.
    ...(product.rating?.count && {
      aggregateRating: {
        '@type': 'AggregateRating',
        ratingValue: product.rating.average,
        reviewCount: product.rating.count,
        bestRating: 5,
        worstRating: 1,
      },
    }),
  }
}

export function breadcrumbJsonLd(items: Array<{ name: string; url: string }>) {
  return {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: items.map((item, index) => ({
      '@type': 'ListItem',
      position: index + 1,
      name: item.name,
      item: item.url,
    })),
  }
}

export function organizationJsonLd(storeName: string, url: string) {
  return {
    '@context': 'https://schema.org',
    '@type': 'Organization',
    name: storeName,
    url,
  }
}
