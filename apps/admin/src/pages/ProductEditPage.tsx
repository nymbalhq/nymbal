import { useState, useEffect, useMemo } from 'react'
import { flushSync } from 'react-dom'
import { useParams, useNavigate, Link } from 'react-router-dom'
import { Save, ArrowLeft, Loader2, Package } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs'
import { Skeleton } from '@/components/ui/skeleton'
import { VariantTable } from '@/components/products/VariantTable'
import { MediaUploader } from '@/components/products/MediaUploader'
import { SeoPreview } from '@/components/products/SeoPreview'
import { AiEnrichButton } from '@/components/products/AiEnrichButton'
import { HistoryTab } from '@/components/history/HistoryTab'
import { UnsavedChangesGuard } from '@/components/common/UnsavedChangesGuard'
import { useProduct, useCreateProduct, useUpdateProduct } from '@/hooks/useProducts'
import { useIntentKey } from '@/hooks/useIntentKey'
import { useStoreCurrency } from '@/hooks/useMe'
import { useCategories } from '@/hooks/useCategories'
import { categoryTree } from '@/lib/category-tree'
import { refusalOf } from '@/lib/api'
import { slugify } from '@/lib/slug'
import { tid } from '@/lib/testid'
import type { ProductSnapshot, ProductStatus, Variant, ProductMedia } from '@nymbalhq/types'

const DEFAULT_PRODUCT: Partial<ProductSnapshot> = {
  name: '',
  slug: '',
  description: '',
  shortDescription: '',
  status: 'draft',
  type: 'simple',
  seoTitle: '',
  seoDescription: '',
  brand: '',
  media: [],
  variants: [],
  categoryIds: [],
  metadata: {},
}

/** The variant fields an existing product's save writes from the table. */
type VariantEdit = Partial<Pick<Variant, 'priceMinor' | 'gtin' | 'weightGrams'>>

function editOf(fields: Partial<Variant>): VariantEdit {
  const edit: VariantEdit = {}
  if (fields.priceMinor !== undefined) edit.priceMinor = fields.priceMinor
  if (fields.gtin !== undefined) edit.gtin = fields.gtin
  if (fields.weightGrams !== undefined) edit.weightGrams = fields.weightGrams
  return edit
}

export function ProductEditPage() {
  const { slug } = useParams<{ slug?: string }>()
  const navigate = useNavigate()
  const isNew = !slug || slug === 'new'

  const { data: existingProduct, isLoading } = useProduct(isNew ? '' : (slug ?? ''))
  const createProduct = useCreateProduct()
  const updateProduct = useUpdateProduct()
  const currency = useStoreCurrency()

  const [form, setForm] = useState<Partial<ProductSnapshot>>(DEFAULT_PRODUCT)
  const [isDirty, setIsDirty] = useState(false)
  // What the merchant changed in an existing product's variants, by variant id.
  const [variantEdits, setVariantEdits] = useState<Record<string, VariantEdit>>({})
  const [slugManual, setSlugManual] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  // One save is one intent: a double click on Save sends one key, the next save another.
  const [saveKey, renewSaveKey] = useIntentKey()

  // The router keeps this page across products (`products/new` and `products/:slug` share it, Cmd-K moves in place),
  // so an unsaved edit is dropped when the slug changes rather than carried to another product.
  useEffect(() => {
    setForm(DEFAULT_PRODUCT)
    setIsDirty(false)
    setVariantEdits({})
    setSlugManual(false)
    setSaveError(null)
  }, [slug])

  // A new copy (a stream frame refetches the detail) never replaces an unsaved edit; once a save makes the form
  // clean, it takes the current copy again.
  useEffect(() => {
    if (existingProduct && !isDirty) {
      setForm(existingProduct)
    }
  }, [existingProduct, isDirty])

  const update = <K extends keyof ProductSnapshot>(field: K, value: ProductSnapshot[K]) => {
    setIsDirty(true)
    setForm((prev) => {
      const next = { ...prev, [field]: value }
      // Auto-slug from name
      if (field === 'name' && !slugManual) {
        next.slug = slugify(value as string)
      }
      return next
    })
  }

  // An existing product's variants are its newest copy under the merchant's own edits, so a price changed elsewhere is
  // shown, and never written back by a save that did not touch it.
  const variants = useMemo(
    () =>
      existingProduct
        ? existingProduct.variants.map((v) => ({ ...v, ...variantEdits[v.id] }))
        : (form.variants ?? []),
    [existingProduct, variantEdits, form.variants],
  )

  const updateVariants = (next: Variant[], changed?: { id: string; fields: Partial<Variant> }) => {
    if (!existingProduct) return update('variants', next)
    if (!changed) return
    setIsDirty(true)
    const edit = editOf(changed.fields)
    if (Object.keys(edit).length === 0) return
    setVariantEdits((prev) => ({ ...prev, [changed.id]: { ...prev[changed.id], ...edit } }))
  }

  // A variant edit stays unsaved until a save carries it.
  const unsaved = isDirty || Object.keys(variantEdits).length > 0

  const handleSave = async () => {
    const idempotencyKey = saveKey
    renewSaveKey()
    setSaveError(null)
    try {
      if (isNew) {
        const created = await createProduct.mutateAsync({ product: form, idempotencyKey })
        // Rendered now, so the unsaved-changes guard already sees a clean form when the navigation reaches it.
        flushSync(() => setIsDirty(false))
        navigate(`/products/${created.slug}`)
      } else if (existingProduct) {
        // The update keeps each own variant's prices, GTIN and weight and nothing else of it; a cleared GTIN is sent as
        // null.
        const data = {
          ...form,
          variants: variants.map(({ id, priceMinor, compareAtPriceMinor, gtin, weightGrams }) => ({
            id,
            priceMinor,
            compareAtPriceMinor,
            gtin: gtin || null,
            weightGrams,
          })),
        }
        const sent = new Map(existingProduct.variants.map((v) => [v.id, variantEdits[v.id]]))
        // The update writes its answer into the detail query before it resolves, so the clean form takes the saved
        // copy, never the one it held off while the merchant typed.
        await updateProduct.mutateAsync({ id: existingProduct.id, data, idempotencyKey })
        setIsDirty(false)
        // Only the edits this save carried are cleared: one typed while it was in flight, here or on the product moved
        // to since, stays.
        setVariantEdits((prev) =>
          Object.fromEntries(Object.entries(prev).filter(([id, edit]) => sent.get(id) !== edit)),
        )
      }
    } catch (err) {
      // The form keeps what was typed, so the merchant can correct it and save again.
      setSaveError(refusalOf(err, 'The product was not saved'))
    }
  }

  const isSaving = createProduct.isPending || updateProduct.isPending

  if (!isNew && isLoading) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-8 w-48" />
        <Skeleton className="h-96 w-full" />
      </div>
    )
  }

  // An unknown or deleted product has nothing to edit: a blank form here would save nothing.
  if (!isNew && !existingProduct) {
    return (
      <div className="flex flex-col items-center justify-center py-20 text-center">
        <Package className="mb-3 h-8 w-8 text-zinc-300" />
        <p className="text-sm text-zinc-500">Product not found</p>
        <Link to="/products" className="mt-3 text-sm text-blue-600 hover:underline">
          ← Back to products
        </Link>
      </div>
    )
  }

  const productId = existingProduct?.id ?? 'new'
  // Enhance checks its suggestion against the texts as the merchant would save them now.
  const enhanceContext = {
    name: form.name,
    description: form.description,
    shortDescription: form.shortDescription,
  }

  return (
    <div className="space-y-4">
      <UnsavedChangesGuard when={unsaved} />
      {/* Header */}
      <div className="flex items-start justify-between">
        <div className="flex items-center gap-3">
          <Link
            to="/products"
            className="flex items-center gap-1.5 text-sm text-zinc-500 hover:text-zinc-700"
          >
            <ArrowLeft className="h-4 w-4" />
            Products
          </Link>
          <span className="text-zinc-300">/</span>
          <h1 className="text-base font-semibold text-zinc-900">
            {isNew ? 'New Product' : form.name || 'Edit Product'}
          </h1>
          {unsaved && (
            <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-medium text-amber-700">
              Unsaved changes
            </span>
          )}
        </div>
        <Button
          onClick={() => void handleSave()}
          disabled={isSaving || !form.name}
          className="gap-1.5"
          data-testid={tid('product', 'save')}
        >
          {isSaving ? (
            <>
              <Loader2 className="h-4 w-4 animate-spin" />
              Saving...
            </>
          ) : (
            <>
              <Save className="h-4 w-4" />
              {isNew ? 'Create Product' : 'Save Changes'}
            </>
          )}
        </Button>
      </div>

      {saveError !== null && (
        <p role="alert" className="rounded-md bg-red-50 px-3 py-2 text-sm text-red-700">
          {saveError}
        </p>
      )}

      {/* Form */}
      <div className="grid grid-cols-1 gap-5 md:grid-cols-3">
        {/* Main column */}
        <div className="md:col-span-2">
          <Tabs defaultValue="general">
            <TabsList className="mb-4">
              <TabsTrigger value="general">General</TabsTrigger>
              <TabsTrigger value="variants" data-testid={tid('product', 'tab', 'variants')}>
                Variants
              </TabsTrigger>
              <TabsTrigger value="media">Media</TabsTrigger>
              <TabsTrigger value="seo">SEO</TabsTrigger>
              {existingProduct && (
                <TabsTrigger value="history" data-testid={tid('product', 'tab', 'history')}>
                  History
                </TabsTrigger>
              )}
            </TabsList>

            {/* General */}
            <TabsContent value="general" className="space-y-4">
              <div className="rounded-lg border border-zinc-200 bg-white p-5 space-y-4">
                <div className="space-y-1.5">
                  <Label>
                    Product Name <span className="text-red-500">*</span>
                  </Label>
                  <Input
                    value={form.name ?? ''}
                    onChange={(e) => update('name', e.target.value)}
                    placeholder="e.g. Classic White T-Shirt"
                    data-testid={tid('product', 'name')}
                    className="text-base"
                  />
                </div>

                <div className="space-y-1.5">
                  <Label>Slug</Label>
                  <div className="flex items-center gap-2">
                    <span className="text-sm text-zinc-400 shrink-0">/products/</span>
                    <Input
                      value={form.slug ?? ''}
                      onChange={(e) => {
                        setSlugManual(true)
                        update('slug', e.target.value)
                      }}
                      placeholder="classic-white-t-shirt"
                      className="font-mono text-sm"
                    />
                  </div>
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <Label>Description</Label>
                    {!isNew && (
                      <AiEnrichButton
                        key={productId}
                        productId={productId}
                        field="description"
                        context={enhanceContext}
                        onApply={(s) => update('description', s)}
                      />
                    )}
                  </div>
                  <Textarea
                    value={form.description ?? ''}
                    onChange={(e) => update('description', e.target.value)}
                    placeholder="Describe this product..."
                    rows={5}
                  />
                </div>

                <div className="space-y-1.5">
                  <Label>Short Description</Label>
                  <Textarea
                    value={form.shortDescription ?? ''}
                    onChange={(e) => update('shortDescription', e.target.value)}
                    placeholder="Brief one-line description..."
                    rows={2}
                  />
                </div>

                <div className="space-y-1.5">
                  <Label>Brand</Label>
                  <Input
                    value={form.brand ?? ''}
                    onChange={(e) => update('brand', e.target.value)}
                    placeholder="e.g. Acme"
                    maxLength={120}
                    data-testid={tid('product', 'brand')}
                  />
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="product-tax-code">Tax code</Label>
                  <Input
                    id="product-tax-code"
                    value={form.taxCode ?? ''}
                    // A blank field is no code (the standard rate); the route refuses '' as a code.
                    onChange={(e) =>
                      update('taxCode', e.target.value.trim() === '' ? null : e.target.value)
                    }
                    placeholder="e.g. reduced"
                    maxLength={64}
                    data-testid={tid('product', 'tax-code')}
                  />
                  <p className="text-xs text-zinc-500">
                    What this product is taxed as: a code from your tax rates or your tax provider.
                    Empty for the standard rate.
                  </p>
                </div>
              </div>
            </TabsContent>

            {/* Variants */}
            <TabsContent value="variants">
              <div className="rounded-lg border border-zinc-200 bg-white p-5">
                <h3 className="text-sm font-semibold text-zinc-900 mb-3">Variants</h3>
                {/* A price is shown and read in the store's currency, so the table waits for it. */}
                {currency !== undefined ? (
                  <VariantTable
                    productId={productId}
                    variants={variants}
                    onChange={updateVariants}
                    currency={currency}
                    existing={!isNew}
                  />
                ) : (
                  <Skeleton className="h-32 w-full" />
                )}
              </div>
            </TabsContent>

            {/* Media */}
            <TabsContent value="media">
              <div className="rounded-lg border border-zinc-200 bg-white p-5">
                <h3 className="text-sm font-semibold text-zinc-900 mb-3">Media</h3>
                <MediaUploader
                  key={form.id ?? 'new'}
                  media={form.media ?? []}
                  onChange={(m: ProductMedia[]) => update('media', m)}
                />
              </div>
            </TabsContent>

            {/* SEO */}
            <TabsContent value="seo" className="space-y-4">
              <div className="rounded-lg border border-zinc-200 bg-white p-5 space-y-4">
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <Label>SEO Title</Label>
                    {!isNew && (
                      <AiEnrichButton
                        key={productId}
                        productId={productId}
                        field="title"
                        context={enhanceContext}
                        onApply={(s) => update('seoTitle', s)}
                        className="scale-90 origin-right"
                      />
                    )}
                  </div>
                  <Input
                    value={form.seoTitle ?? ''}
                    onChange={(e) => update('seoTitle', e.target.value)}
                    placeholder={form.name ?? 'SEO title...'}
                  />
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <Label>SEO Description</Label>
                    {!isNew && (
                      <AiEnrichButton
                        key={productId}
                        productId={productId}
                        field="seoDescription"
                        context={enhanceContext}
                        onApply={(s) => update('seoDescription', s)}
                        className="scale-90 origin-right"
                      />
                    )}
                  </div>
                  <Textarea
                    value={form.seoDescription ?? ''}
                    onChange={(e) => update('seoDescription', e.target.value)}
                    placeholder="Meta description for search engines..."
                    rows={3}
                  />
                </div>

                <div className="pt-2 border-t border-zinc-100">
                  <p className="text-xs font-medium uppercase tracking-wider text-zinc-400 mb-3">
                    Preview
                  </p>
                  <SeoPreview
                    title={form.seoTitle || form.name || ''}
                    description={form.seoDescription || form.shortDescription || ''}
                    url={`https://yourstore.com/products/${form.slug ?? ''}`}
                  />
                </div>
              </div>
            </TabsContent>

            {existingProduct && (
              <TabsContent value="history">
                <div className="rounded-lg border border-zinc-200 bg-white p-5">
                  <HistoryTab
                    collection="products"
                    id={existingProduct.id}
                    detailPath={`/api/admin/products/${encodeURIComponent(existingProduct.id)}`}
                  />
                </div>
              </TabsContent>
            )}
          </Tabs>
        </div>

        {/* Sidebar */}
        <div className="space-y-4">
          {/* Status */}
          <div className="rounded-lg border border-zinc-200 bg-white p-4 space-y-3">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">Status</h3>
            <Select
              value={form.status ?? 'draft'}
              onValueChange={(v) => update('status', v as ProductStatus)}
            >
              <SelectTrigger data-testid={tid('product', 'status')}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="draft">Draft</SelectItem>
                <SelectItem value="active">Active</SelectItem>
                <SelectItem value="archived">Archived</SelectItem>
              </SelectContent>
            </Select>
            <p className="text-xs text-zinc-400">
              {form.status === 'draft' && 'Not visible to customers.'}
              {form.status === 'active' && 'Visible and purchasable.'}
              {form.status === 'archived' && 'Hidden, not purchasable.'}
            </p>
          </div>

          {/* Type */}
          <div className="rounded-lg border border-zinc-200 bg-white p-4 space-y-3">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
              Product Type
            </h3>
            <Select
              value={form.type ?? 'simple'}
              onValueChange={(v) => update('type', v as 'simple' | 'variable')}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="simple">Simple</SelectItem>
                <SelectItem value="variable">Variable</SelectItem>
              </SelectContent>
            </Select>
          </div>

          <CategoriesCard
            checked={form.categoryIds ?? []}
            onChange={(ids) => update('categoryIds', ids)}
          />

          {/* Summary */}
          {!isNew && existingProduct && (
            <div className="rounded-lg border border-zinc-200 bg-white p-4 space-y-2 text-xs text-zinc-500">
              <h3 className="font-semibold uppercase tracking-wider text-zinc-400">Summary</h3>
              <div className="flex justify-between">
                <span>Variants</span>
                <span className="font-medium text-zinc-700">{existingProduct.variants.length}</span>
              </div>
              <div className="flex justify-between">
                <span>Total stock</span>
                <span className="font-mono font-medium text-zinc-700">
                  {existingProduct.variants.reduce((a, v) => a + v.stock, 0)}
                </span>
              </div>
              <div className="flex justify-between">
                <span>Media</span>
                <span className="font-medium text-zinc-700">{existingProduct.media.length}</span>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

/** The categories the product is in, one checkbox per category, indented as the tree. */
function CategoriesCard({
  checked,
  onChange,
}: {
  checked: readonly string[]
  onChange: (ids: string[]) => void
}) {
  const { data: categories, isLoading, isError } = useCategories()
  const toggle = (id: string) =>
    onChange(checked.includes(id) ? checked.filter((c) => c !== id) : [...checked, id])

  return (
    <div
      className="min-w-0 rounded-lg border border-zinc-200 bg-white p-4 space-y-3"
      data-testid={tid('product', 'categories')}
    >
      <h3 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">Categories</h3>
      {isLoading ? (
        <Skeleton className="h-16 w-full" />
      ) : isError ? (
        <p className="text-xs text-zinc-500">The categories could not be loaded.</p>
      ) : !categories || categories.length === 0 ? (
        <p className="text-xs text-zinc-500">
          No categories yet.{' '}
          <Link to="/categories" className="text-blue-600 hover:underline">
            Make one
          </Link>
        </p>
      ) : (
        <ul className="space-y-1.5">
          {categoryTree(categories).map(({ category, depth }) => (
            <li key={category.id} style={{ paddingLeft: `${depth}rem` }}>
              <label className="flex items-start gap-2 text-sm text-zinc-700">
                <input
                  type="checkbox"
                  className="mt-0.5 shrink-0"
                  checked={checked.includes(category.id)}
                  onChange={() => toggle(category.id)}
                  data-testid={tid('product', 'category', category.id)}
                />
                <span className="min-w-0 break-all">{category.name}</span>
              </label>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

export const productEditHandle = {
  breadcrumb: (_params: Record<string, string | undefined>) => 'Edit',
}
export const productNewHandle = {
  breadcrumb: () => 'New Product',
}
