import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { api } from '@/lib/api'
import type { ProductSnapshot, Variant } from '@nymbalhq/types'
import { urlPath } from '@/lib/url-path'

interface ProductFilters {
  status?: string | undefined
  q?: string | undefined
  sort?: string | undefined
  limit?: number | undefined
  offset?: number | undefined
}

export function useProducts(filters: ProductFilters = {}) {
  return useQuery({
    queryKey: ['products', 'list', filters],
    queryFn: () => api.get<ProductSnapshot[]>('/api/admin/products', filters as Record<string, string | number | boolean | undefined | null>),
  })
}

export function useProduct(idOrSlug: string) {
  return useQuery({
    queryKey: ['products', 'detail', idOrSlug],
    queryFn: () => api.get<ProductSnapshot>(urlPath`/api/admin/products/${idOrSlug}`),
    enabled: !!idOrSlug && idOrSlug !== 'new',
  })
}

export function useCreateProduct() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ product, idempotencyKey }: { product: Partial<ProductSnapshot>; idempotencyKey?: string }) =>
      api.post<ProductSnapshot>(
        '/api/admin/products',
        product,
        idempotencyKey === undefined ? undefined : { idempotencyKey },
      ),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['products', 'list'] })
    },
  })
}

/** The update's body: a variant is its id and the price, GTIN or weight to write; a field left out keeps its value. */
export type ProductPatch = Omit<Partial<ProductSnapshot>, 'variants'> & {
  variants?: Array<Pick<Variant, 'id'> & Partial<Pick<Variant, 'priceMinor' | 'gtin' | 'weightGrams'>>>
}

export function useUpdateProduct() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({
      id,
      data,
      idempotencyKey,
    }: {
      id: string
      data: ProductPatch
      idempotencyKey?: string
    }) =>
      api.patch<ProductSnapshot>(
        urlPath`/api/admin/products/${id}`,
        data,
        idempotencyKey === undefined ? undefined : { idempotencyKey },
      ),
    onSuccess: (updated) => {
      queryClient.setQueryData(['products', 'detail', updated.id], updated)
      queryClient.setQueryData(['products', 'detail', updated.slug], updated)
      queryClient.invalidateQueries({ queryKey: ['products', 'list'] })
    },
  })
}

export function useDeleteProduct() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => api.delete<{ ok: true }>(urlPath`/api/admin/products/${id}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['products', 'list'] })
    },
  })
}

export function usePublishProduct() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => api.post<{ ok: true }>(urlPath`/api/admin/products/${id}/publish`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['products'] })
    },
  })
}

export function useUnpublishProduct() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => api.post<{ ok: true }>(urlPath`/api/admin/products/${id}/unpublish`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['products'] })
    },
  })
}

/** Mutation keys of the row actions, so a page can tell which products have one in flight. */
export const DUPLICATE_PRODUCT_KEY = ['products', 'duplicate'] as const
export const ARCHIVE_PRODUCT_KEY = ['products', 'archive'] as const

export function useDuplicateProduct() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationKey: DUPLICATE_PRODUCT_KEY,
    mutationFn: (id: string) => api.post<ProductSnapshot>(urlPath`/api/admin/products/${id}/duplicate`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['products', 'list'] })
    },
  })
}

export function useArchiveProduct() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationKey: ARCHIVE_PRODUCT_KEY,
    mutationFn: (id: string) => api.post<ProductSnapshot>(urlPath`/api/admin/products/${id}/archive`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['products'] })
    },
  })
}

export function useEnhanceProduct() {
  return useMutation({
    mutationFn: ({ id, field, context }: { id: string; field: string; context?: Record<string, string> }) =>
      api.post<{ suggestion: string; warnings: string[] }>(urlPath`/api/admin/products/${id}/enhance`, { field, context }),
  })
}
