import { useState, useEffect, useMemo } from 'react'
import { flushSync } from 'react-dom'
import { useParams, useNavigate, Link } from 'react-router'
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
import { VariantTable, type VariantEdit } from '@/components/products/VariantTable'
import { MediaUploader } from '@/components/products/MediaUploader'
import { SeoPreview } from '@/components/products/SeoPreview'
import { AiEnrichButton } from '@/components/products/AiEnrichButton'
import { HistoryTab } from '@/components/history/HistoryTab'
import { UnsavedChangesGuard } from '@/components/common/UnsavedChangesGuard'
import {
  useProduct,
  useCreateProduct,
  useUpdateProduct,
  type ProductPatch,
} from '@/hooks/useProducts'
import { useIntentKey } from '@/hooks/useIntentKey'
import { useStoreCurrency } from '@/hooks/useMe'
import { useCategories } from '@/hooks/useCategories'
import { categoryTree } from '@/lib/category-tree'
import { refusalOf } from '@/lib/api'
import { slugify } from '@/lib/slug'
import { tid } from '@/lib/testid'
import { unreadLine, type UnreadEntry } from '@/lib/variant-entry'
import type { ProductSnapshot, ProductStatus, Variant, ProductMedia } from '@nymbalhq/types'
import { urlPath } from '@/lib/url-path'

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

/** The fields of an existing product the page edits; its save sends those edited and no other. */
type EditedField =
  | 'name'
  | 'description'
  | 'shortDescription'
  | 'status'
  | 'type'
  | 'seoTitle'
  | 'seoDescription'
  | 'brand'
  | 'taxCode'
  | 'media'
  | 'categoryIds'
type VariantField = 'priceMinor' | 'gtin' | 'weightGrams'

/** One edit of one field. Each is its own object, so a save's answer drops the edits it carried by identity and never
 *  an equal value typed since, here or on another product. */
interface Edit<T = unknown> {
  value: T
}

type VariantEdits = { [F in VariantField]?: Edit<Variant[F]> }

interface Edits {
  /** The product these edits belong to, by the slug the page shows. */
  of: string | undefined
  fields: { [K in EditedField]?: Edit<ProductSnapshot[K]> }
  variants: Record<string, VariantEdits>
  /**
   * The price or weight being typed, over the edits above: empty while its text cannot be read, so the value under it,
   * an unsaved edit or the newest copy's, is the one shown after it and saved.
   */
  typing: { id: string; edits: VariantEdits } | null
}

const noEdits = (of: string | undefined): Edits => ({ of, fields: {}, variants: {}, typing: null })

const withVariantEdits = (edits: Edits, id: string, of: VariantEdits): Edits => ({
  ...edits,
  variants: { ...edits.variants, [id]: { ...edits.variants[id], ...of } },
})

/** `edits` with the typing ended: what it last read is an edit like any other. */
const settled = (edits: Edits): Edits =>
  edits.typing
    ? { ...withVariantEdits(edits, edits.typing.id, edits.typing.edits), typing: null }
    : edits

/** Text a variant's box could not read; `left` once the box is left, which is when it is said. */
type Unread = UnreadEntry & { id: string; left?: true; line?: string; created?: string }

/** Which variant a line speaks of, when there are several: by name, or by place when the name is blank or shared. */
function variantLabel(variants: Variant[], variant: Variant): string {
  if (variants.length < 2) return ''
  const named =
    variant.name.trim() !== '' && variants.every((v) => v === variant || v.name !== variant.name)
  return `${named ? variant.name : `Variant ${variants.indexOf(variant) + 1}`}: `
}

const valuesOf = <T extends Record<string, Edit | undefined>>(edits: T) =>
  Object.fromEntries(Object.entries(edits).map(([key, edit]) => [key, edit!.value])) as {
    [K in keyof T]: NonNullable<T[K]>['value']
  }

/** The variant fields a table change sets, a cleared GTIN as null. */
function variantEditsOf(fields: Partial<Variant>): VariantEdits {
  const edit: VariantEdits = {}
  if (fields.priceMinor !== undefined) edit.priceMinor = { value: fields.priceMinor }
  if (fields.gtin !== undefined) edit.gtin = { value: fields.gtin || null }
  if (fields.weightGrams !== undefined) edit.weightGrams = { value: fields.weightGrams }
  return edit
}

/** The update's body for `edits` on `product`, and the edits it carries. */
function patchOf(
  product: ProductSnapshot,
  edits: Edits,
): { patch: ProductPatch; carried: Set<Edit> } {
  const carried = new Set<Edit>(Object.values(edits.fields))
  const patch: ProductPatch = valuesOf(edits.fields)
  // A variant no longer in the product is not shown, so its edit is not sent either.
  const entries = product.variants.flatMap(({ id }) => {
    const fields = edits.variants[id] ?? {}
    for (const edit of Object.values(fields)) carried.add(edit)
    return Object.keys(fields).length > 0 ? [{ id, ...valuesOf(fields) }] : []
  })
  if (entries.length > 0) patch.variants = entries
  return { patch, carried }
}

/** `edits` without those in `carried`. */
function without(edits: Edits, carried: Set<Edit>): Edits {
  const kept = <T extends Record<string, Edit | undefined>>(of: T) =>
    Object.fromEntries(Object.entries(of).filter(([, edit]) => !carried.has(edit!))) as T
  const variants = Object.fromEntries(
    Object.entries(edits.variants)
      .map(([id, fields]) => [id, kept(fields)] as const)
      .filter(([, fields]) => Object.keys(fields).length > 0),
  )
  return { ...edits, fields: kept(edits.fields), variants }
}

export function ProductEditPage() {
  const { slug } = useParams<{ slug?: string }>()
  const navigate = useNavigate()
  const isNew = !slug || slug === 'new'

  const { data: existingProduct, isLoading } = useProduct(isNew ? '' : (slug ?? ''))
  const createProduct = useCreateProduct()
  const updateProduct = useUpdateProduct()
  const currency = useStoreCurrency()

  // A new product's form, posted whole by Create.
  const [draft, setDraft] = useState<Partial<ProductSnapshot>>(DEFAULT_PRODUCT)
  const [isDirty, setIsDirty] = useState(false)
  // An existing product's edits; the form shows its newest copy under them.
  const [edits, setEdits] = useState<Edits>(() => noEdits(slug))
  const [slugManual, setSlugManual] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  // Text typed in a variant's price or weight box that could not be read, one entry per box, said once the box is left.
  // Create writes each line out (`line`) for the new product's page (`created`), where the variant ids are new.
  const [unread, setUnread] = useState<Unread[]>([])
  // One save is one intent: a double click on Save sends one key, the next save another.
  const [saveKey, renewSaveKey] = useIntentKey()

  // The router keeps this page across products (`products/new` and `products/:slug` share it, Cmd-K moves in place),
  // so an unsaved edit is dropped when the slug changes rather than carried to another product. The edits go in this
  // render, so no frame shows one product's edits over another.
  if (edits.of !== slug) setEdits(noEdits(slug))
  useEffect(() => {
    setDraft(DEFAULT_PRODUCT)
    setIsDirty(false)
    setSlugManual(false)
    setSaveError(null)
    setUnread((prev) =>
      prev.filter((entry) => entry.created !== undefined && entry.created === slug),
    )
  }, [slug])

  const form: Partial<ProductSnapshot> = isNew
    ? draft
    : { ...existingProduct, ...valuesOf(edits.fields) }

  const update = <K extends EditedField>(field: K, value: ProductSnapshot[K]) => {
    if (isNew) {
      setIsDirty(true)
      setDraft((prev) => ({
        ...prev,
        [field]: value,
        ...(field === 'name' && !slugManual && { slug: slugify(value as string) }),
      }))
      return
    }
    setEdits((prev) => ({ ...prev, fields: { ...prev.fields, [field]: { value } } }))
  }

  // The edits as Save would send them now.
  const current = useMemo(() => settled(edits), [edits])
  // An existing product's variants are its newest copy under the merchant's own edits, so a price changed elsewhere is
  // shown, and never written back by a save that did not touch it.
  const variants = useMemo(
    () =>
      existingProduct
        ? existingProduct.variants.map((v) => ({ ...v, ...valuesOf(current.variants[v.id] ?? {}) }))
        : (draft.variants ?? []),
    [existingProduct, current.variants, draft.variants],
  )

  /** An entry's line, built from the variants on screen so it names its row as it is now; none once the row is gone. */
  const lineOf = (entry: Unread): string | undefined => {
    if (entry.line !== undefined) return entry.line
    const variant = variants.find((v) => v.id === entry.id)
    if (!entry.left || !variant || currency === undefined) return undefined
    return variantLabel(variants, variant) + unreadLine(entry, variant, currency)
  }
  const lines = unread.map(lineOf).filter((line) => line !== undefined)

  /** The price or weight box is left: by the cursor, by Save, or by a tab that takes the box away. */
  const leaveBox = () => {
    setEdits(settled)
    setUnread((prev) => prev.map((entry) => ({ ...entry, left: true })))
  }

  const updateVariants = (next: Variant[], changed?: VariantEdit) => {
    if (changed?.typing) {
      const { id, typing: field, unread: text } = changed
      // A written-out line speaks of the product as created, so typing in any of its boxes ends it.
      setUnread((prev) => [
        ...prev.filter((e) => e.line === undefined && (e.id !== id || e.field !== field)),
        ...(text ? [{ ...text, id }] : []),
      ])
    }
    if (isNew) {
      setIsDirty(true)
      setDraft((prev) => ({ ...prev, variants: next }))
      return
    }
    if (!changed) return
    const { id, typing } = changed
    const edit = variantEditsOf(changed.fields)
    setEdits((prev) =>
      typing ? { ...prev, typing: { id, edits: edit } } : withVariantEdits(prev, id, edit),
    )
  }

  const pending = existingProduct ? patchOf(existingProduct, current) : null
  // Text in a price or weight box that cannot be read is nothing to send, but leaving the page would lose it.
  const unsaved = isNew
    ? isDirty
    : Object.keys(pending?.patch ?? {}).length > 0 || edits.typing !== null

  const handleSave = async () => {
    setSaveError(null)
    // A touch screen can press Save with the cursor still in a price or weight box: the box is left, so it shows the
    // value saved and not text that was not.
    if (
      (edits.typing || unread.some((entry) => !entry.left)) &&
      document.activeElement instanceof HTMLElement
    ) {
      document.activeElement.blur()
    }
    setEdits(settled)
    if (!isNew && pending && Object.keys(pending.patch).length === 0) return
    const idempotencyKey = saveKey
    renewSaveKey()
    try {
      if (isNew) {
        const created = await createProduct.mutateAsync({ product: draft, idempotencyKey })
        // Rendered now, so the unsaved-changes guard already sees a clean form when the navigation reaches it.
        flushSync(() => setIsDirty(false))
        setUnread((prev) =>
          prev.flatMap((entry) => {
            const line = lineOf({ ...entry, left: true })
            return line === undefined ? [] : [{ ...entry, line, created: created.slug }]
          }),
        )
        navigate(urlPath`/products/${created.slug}`)
      } else if (existingProduct && pending) {
        await updateProduct.mutateAsync({
          id: existingProduct.id,
          data: pending.patch,
          idempotencyKey,
        })
        // Only the edits this save carried are cleared: one typed while it was in flight, here or on the product moved
        // to since, stays.
        setEdits((prev) => without(prev, pending.carried))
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
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
          <Link
            to="/products"
            className="flex items-center gap-1.5 text-sm text-zinc-500 hover:text-zinc-700"
          >
            <ArrowLeft className="h-4 w-4" />
            Products
          </Link>
          <span className="text-zinc-300">/</span>
          <h1 className="min-w-0 text-base font-semibold text-zinc-900 [overflow-wrap:anywhere]">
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
          className="shrink-0 gap-1.5"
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
          {/* A tab opens on the press, which takes a box away before it is left: the typing in it ends here. */}
          <Tabs defaultValue="general" onValueChange={leaveBox}>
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
                    {/* An existing product's slug is not changed by its save, so it is shown, not edited. */}
                    <Input
                      value={form.slug ?? ''}
                      readOnly={!isNew}
                      onChange={(e) => {
                        if (!isNew) return
                        setSlugManual(true)
                        setIsDirty(true)
                        setDraft((prev) => ({ ...prev, slug: e.target.value }))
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
                    onTyped={leaveBox}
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
                  key={existingProduct?.id ?? 'new'}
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
                    detailPath={urlPath`/api/admin/products/${existingProduct.id}`}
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

      {/* Always here, so a screen reader hears a line when it comes; last on the page and stuck to the
          window's foot, so it moves nothing above it and the page can scroll clear of it. */}
      <div
        role="status"
        className={
          lines.length > 0
            ? 'sticky bottom-4 z-50 mx-auto max-h-[40vh] max-w-xl space-y-1 overflow-y-auto rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800 shadow [overflow-wrap:anywhere]'
            : 'sr-only'
        }
      >
        {lines.map((line) => (
          <p key={line}>{line}</p>
        ))}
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
