import { useQuery, useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { api } from '@/lib/api'
import { useIntentKey } from '@/hooks/useIntentKey'
import type { OrderHistoryEntry } from '@nymbalhq/types'
import type {
  AdminOrder,
  OrderWithHistory,
  NoteEntry,
  RefundAnswer,
  ResendConfirmationAnswer,
} from '@/types'
import { urlPath } from '@/lib/url-path'

interface OrderFilters {
  status?: string | undefined
  payment?: string | undefined
  dateFrom?: string | undefined
  dateTo?: string | undefined
  customer?: string | undefined
  q?: string | undefined
  sort?: string | undefined
  limit?: number | undefined
  offset?: number | undefined
}

export function useOrders(filters: OrderFilters = {}) {
  return useQuery({
    queryKey: ['orders', 'list', filters],
    queryFn: () =>
      api.get<AdminOrder[]>(
        '/api/admin/orders',
        filters as Record<string, string | number | boolean | undefined | null>,
      ),
  })
}

/** How many orders are pending, as the API counts them under that filter. */
export function usePendingOrderCount() {
  return useQuery({
    queryKey: ['orders', 'count', 'pending'],
    queryFn: async () => {
      const page = await api.getPage<AdminOrder[]>('/api/admin/orders', {
        status: 'pending',
        limit: 1,
      })
      return Number(page.meta?.['total'] ?? 0)
    },
  })
}

export function useOrder(orderNumber: string) {
  return useQuery({
    queryKey: ['orders', 'detail', orderNumber],
    queryFn: () => api.get<OrderWithHistory>(urlPath`/api/admin/orders/${orderNumber}`),
    enabled: !!orderNumber,
  })
}

export function useOrderTimeline(orderId: string) {
  return useQuery({
    queryKey: ['orders', 'timeline', orderId],
    queryFn: () => api.get<OrderHistoryEntry[]>(urlPath`/api/admin/orders/${orderId}/timeline`),
    enabled: !!orderId,
  })
}

export function useOrderNotes(orderId: string) {
  return useQuery({
    queryKey: ['orders', 'notes', orderId],
    // GET /api/admin/orders/:id/notes returns NoteEntry[] inside the envelope
    queryFn: () => api.get<NoteEntry[]>(urlPath`/api/admin/orders/${orderId}/notes`),
    enabled: !!orderId,
  })
}

/**
 * A refused move means the page's copy of the order is stale (another admin or a webhook moved it): read it again
 * rather than wait for the realtime stream. The mutation knows the order's id, not the number the detail is keyed by.
 */
function refetchRefusedOrder(queryClient: QueryClient): Promise<void> {
  return queryClient.invalidateQueries({ queryKey: ['orders', 'detail'] })
}

export function useUpdateOrderStatus() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async ({
      orderId,
      action,
      body,
    }: {
      orderId: string
      action: string
      body?: Record<string, unknown>
    }) => {
      return api.post<AdminOrder>(urlPath`/api/admin/orders/${orderId}/${action}`, body)
    },
    onSuccess: (updatedOrder) => {
      queryClient.setQueryData(
        ['orders', 'detail', updatedOrder.orderNumber],
        (old: OrderWithHistory | undefined) => (old ? { ...old, ...updatedOrder } : updatedOrder),
      )
      // Refetch the detail document so the status history/timeline stays in sync
      queryClient.invalidateQueries({ queryKey: ['orders', 'detail', updatedOrder.orderNumber] })
      queryClient.invalidateQueries({ queryKey: ['orders', 'list'] })
      queryClient.invalidateQueries({ queryKey: ['dashboard'] })
    },
  })
}

export function useCancelOrder() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ orderId, reason }: { orderId: string; reason?: string }) =>
      api.post<AdminOrder>(urlPath`/api/admin/orders/${orderId}/cancel`, { reason }),
    onSuccess: (updatedOrder) => {
      queryClient.setQueryData(
        ['orders', 'detail', updatedOrder.orderNumber],
        (old: OrderWithHistory | undefined) => (old ? { ...old, ...updatedOrder } : updatedOrder),
      )
      queryClient.invalidateQueries({ queryKey: ['orders', 'list'] })
    },
    onError: () => refetchRefusedOrder(queryClient),
  })
}

/** Records a payment taken outside the store: a manual capture of the order's total, which confirms it. */
export function useMarkPaidOrder() {
  const queryClient = useQueryClient()
  const [idempotencyKey, renewKey] = useIntentKey()
  return useMutation({
    mutationFn: ({ orderId, note }: { orderId: string; note?: string }) =>
      api.post<AdminOrder>(urlPath`/api/admin/orders/${orderId}/mark-paid`, note ? { note } : {}, {
        idempotencyKey,
      }),
    onSuccess: (updatedOrder) => {
      queryClient.setQueryData(
        ['orders', 'detail', updatedOrder.orderNumber],
        (old: OrderWithHistory | undefined) => (old ? { ...old, ...updatedOrder } : updatedOrder),
      )
      queryClient.invalidateQueries({ queryKey: ['orders', 'detail', updatedOrder.orderNumber] })
      queryClient.invalidateQueries({ queryKey: ['orders', 'list'] })
      queryClient.invalidateQueries({ queryKey: ['dashboard'] })
    },
    onError: () => refetchRefusedOrder(queryClient),
    onSettled: renewKey,
  })
}

export function useMarkDeliveredOrder() {
  const queryClient = useQueryClient()
  const [idempotencyKey, renewKey] = useIntentKey()
  return useMutation({
    mutationFn: (orderId: string) =>
      api.post<AdminOrder>(urlPath`/api/admin/orders/${orderId}/mark-delivered`, undefined, {
        idempotencyKey,
      }),
    onSuccess: (updatedOrder) => {
      queryClient.setQueryData(
        ['orders', 'detail', updatedOrder.orderNumber],
        (old: OrderWithHistory | undefined) => (old ? { ...old, ...updatedOrder } : updatedOrder),
      )
      queryClient.invalidateQueries({ queryKey: ['orders', 'list'] })
    },
    onError: () => refetchRefusedOrder(queryClient),
    onSettled: renewKey,
  })
}

export function useShipOrder() {
  const queryClient = useQueryClient()
  const [idempotencyKey, renewKey] = useIntentKey()
  return useMutation({
    mutationFn: ({
      orderId,
      trackingNumber,
      carrier,
    }: {
      orderId: string
      trackingNumber: string
      carrier: string
    }) =>
      api.post<AdminOrder>(
        urlPath`/api/admin/orders/${orderId}/ship`,
        { trackingNumber, carrier },
        { idempotencyKey },
      ),
    onSuccess: (updatedOrder) => {
      queryClient.setQueryData(
        ['orders', 'detail', updatedOrder.orderNumber],
        (old: OrderWithHistory | undefined) => (old ? { ...old, ...updatedOrder } : updatedOrder),
      )
      queryClient.invalidateQueries({ queryKey: ['orders', 'list'] })
    },
    onError: () => refetchRefusedOrder(queryClient),
    onSettled: renewKey,
  })
}

/** A refund of an amount up to what is refundable; the page is refetched before the mutation settles. */
export function useRefundOrder() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({
      orderId,
      amountMinor,
      reason,
      requestId,
      variantId,
    }: {
      orderId: string
      amountMinor: number
      reason?: string
      /** Sent again on a retry of the same refund, so the server makes it once. */
      requestId: string
      /** The order line the refund is for; absent for one not tied to a product. */
      variantId?: string
    }) =>
      api.post<RefundAnswer>(urlPath`/api/admin/orders/${orderId}/refund`, {
        amountMinor,
        requestId,
        ...(reason && { reason }),
        ...(variantId !== undefined && { variantId }),
      }),
    onSuccess: async (answer) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['orders', 'detail', answer.order.orderNumber] }),
        queryClient.invalidateQueries({ queryKey: ['orders', 'list'] }),
        queryClient.invalidateQueries({ queryKey: ['dashboard'] }),
      ])
    },
  })
}

/**
 * Queues the order's confirmation email again. Every call before the request settles carries one Idempotency-Key,
 * so a double click queues one email; the next intent gets its own.
 */
export function useResendConfirmation() {
  const [idempotencyKey, renewKey] = useIntentKey()
  return useMutation({
    mutationFn: ({ orderId }: { orderId: string }) =>
      api.post<ResendConfirmationAnswer>(
        urlPath`/api/admin/orders/${orderId}/resend-confirmation`,
        undefined,
        { idempotencyKey },
      ),
    onSettled: renewKey,
  })
}

export function useAddOrderNote() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ orderId, body }: { orderId: string; body: string }) =>
      api.post<{ note: NoteEntry }>(urlPath`/api/admin/orders/${orderId}/notes`, { body }),
    onSuccess: (data, vars) => {
      queryClient.invalidateQueries({ queryKey: ['orders', 'notes', vars.orderId] })
    },
  })
}
