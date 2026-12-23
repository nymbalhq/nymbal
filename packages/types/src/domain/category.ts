export interface Category {
  id: string
  parentId: string | null
  name: string
  slug: string
  description: string
  /** The category page's whole `<title>` when set; '' keeps the store's default. */
  seoTitle: string
  seoDescription: string
  /** Plain text, paragraphs separated by a blank line, shown under the category's product grid. */
  guide: string
  position: number
  createdAt: string
}

/** A category as the storefront's list carries it: what navigation needs, without the page's own copy. */
export type CategorySummary = Omit<Category, 'seoTitle' | 'seoDescription' | 'guide'>
