import {
  NotFoundError,
  type Category,
  type CategorySummary,
  type DocumentStoreAdapter,
  type HttpAdapter,
} from '@nymbalhq/types'
import { fail, ok, renderError } from './envelope.js'

type StoredCategory = Partial<Category> & CategorySummary & { storeId: string }

/** The list leaves out each category's page copy: every home page and nav fragment carries the list in its HTML. */
function summaryOf(
  doc: StoredCategory,
): Omit<StoredCategory, 'seoTitle' | 'seoDescription' | 'guide'> {
  const { seoTitle: _title, seoDescription: _description, guide: _guide, ...summary } = doc
  return summary
}

export function registerCategoryRoutes(
  adapter: HttpAdapter,
  documentStore: DocumentStoreAdapter,
  storeName: string,
): void {
  adapter.registerRoute('GET', '/api/categories', async (ctx) => {
    try {
      const all: StoredCategory[] = []
      let cursor: string | undefined
      do {
        const page = await documentStore.query<StoredCategory>('categories', {
          partitionKey: { field: 'storeId', value: storeName },
          limit: 500,
          ...(cursor !== undefined && { cursor }),
        })
        all.push(...page.items)
        cursor = page.nextCursor ?? undefined
      } while (cursor !== undefined)
      return ok(all.sort((a, b) => (a.position ?? 0) - (b.position ?? 0)).map(summaryOf))
    } catch (err) {
      return renderError(err, ctx.logger)
    }
  })

  adapter.registerRoute('GET', '/api/categories/:slug', async (ctx) => {
    try {
      const slug = ctx.params.slug
      if (!slug) return fail('categories.slug_required', 'slug param required', 400)
      const doc = await documentStore.get<StoredCategory>('categories', slug)
      if (!doc) throw new NotFoundError('category', slug)
      // A document written before the copy fields existed lacks their keys; such a category has never had copy.
      return ok({
        ...doc,
        seoTitle: doc.seoTitle ?? '',
        seoDescription: doc.seoDescription ?? '',
        guide: doc.guide ?? '',
      })
    } catch (err) {
      return renderError(err, ctx.logger)
    }
  })
}
