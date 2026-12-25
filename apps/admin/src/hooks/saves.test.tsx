import type { ReactNode } from 'react'
import { QueryClient, QueryClientProvider, type QueryKey } from '@tanstack/react-query'
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAdjustStock } from './useInventory'
import {
  useCancelOrder,
  useMarkDeliveredOrder,
  useMarkPaidOrder,
  useRefundOrder,
  useResendConfirmation,
  useShipOrder,
  useUpdateOrderStatus,
} from './useOrders'
import {
  useArchiveProduct,
  useCreateProduct,
  useDeleteProduct,
  useDuplicateProduct,
  usePublishProduct,
  useUnpublishProduct,
  useUpdateProduct,
} from './useProducts'

// What each order, stock and product save sends, and which open views it brings up to date, against a fake API that
// records every write.

interface Sent {
  request: string
  body: unknown
  key: string | null
}

const ORDER = { id: 'o-1', orderNumber: 'NYM-1', status: 'moved', updatedAt: 'later' }
const PRODUCT = { id: 'p-1', slug: 'scarf', name: 'Scarf' }

let sent: Sent[] = []
let status = 200

beforeEach(() => {
  sent = []
  status = 200
  vi.stubGlobal('fetch', async (path: string, init: RequestInit = {}) => {
    if (path === '/api/csrf') return new Response(JSON.stringify({ data: { token: 't' } }))
    sent.push({
      request: `${init.method} ${path}`,
      body: init.body === undefined ? undefined : JSON.parse(String(init.body)),
      key: new Headers(init.headers).get('idempotency-key'),
    })
    if (status !== 200) {
      return new Response(JSON.stringify({ error: { code: 'refused', message: 'no' } }), { status })
    }
    const answer = path.endsWith('/refund')
      ? { order: ORDER }
      : path.includes('/products')
        ? PRODUCT
        : ORDER
    return new Response(JSON.stringify({ data: answer }))
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

const DETAIL = ['orders', 'detail', 'NYM-1']
const ORDERS = ['orders', 'list', {}]
const VIEWS: QueryKey[] = [
  DETAIL,
  ORDERS,
  ['dashboard'],
  ['orders', 'detail', 'NYM-2'],
  ['products', 'list', {}],
  ['inventory', 'list', {}],
  ['customers', 'list', {}],
]

type Save = { mutateAsync: (input: never) => Promise<unknown> }

/** A save's hook, over a cache that holds every view. */
function open(useSave: () => Save) {
  const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } })
  for (const key of VIEWS) queryClient.setQueryData(key, [])
  queryClient.setQueryData(DETAIL, { id: 'o-1', status: 'before', history: ['placed'] })
  const { result } = renderHook(useSave, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    ),
  })
  return {
    queryClient,
    send: (input: unknown) => result.current.mutateAsync(input as never).catch(() => undefined),
    stale: () => VIEWS.filter((key) => queryClient.getQueryState(key)?.isInvalidated),
  }
}

const DASHBOARD = ['dashboard']
const PRODUCTS = ['products', 'list', {}]
const STOCK = ['inventory', 'list', {}]
const CUSTOMERS = ['customers', 'list', {}]
const OTHER_ORDER = ['orders', 'detail', 'NYM-2']

describe('what a save sends', () => {
  const orderPath = (action: string) => `POST /api/admin/orders/o-1/${action}`
  const refund = { orderId: 'o-1', amountMinor: 1250, requestId: 'r-1' }
  const adjust = { variantId: 'v-1', delta: -2, reason: 'damaged' }
  const SAVES: Array<[string, () => Save, unknown, string, unknown, QueryKey[]]> = [
    [
      'a status move',
      useUpdateOrderStatus,
      { orderId: 'o-1', action: 'process', body: { note: 'n' } },
      orderPath('process'),
      { note: 'n' },
      [DETAIL, ORDERS, DASHBOARD],
    ],
    [
      'a cancel',
      useCancelOrder,
      { orderId: 'o-1', reason: 'duplicate' },
      orderPath('cancel'),
      { reason: 'duplicate' },
      [ORDERS],
    ],
    [
      'a payment taken outside the store',
      useMarkPaidOrder,
      { orderId: 'o-1', note: 'cash' },
      orderPath('mark-paid'),
      { note: 'cash' },
      [DETAIL, ORDERS, DASHBOARD],
    ],
    ['a delivery', useMarkDeliveredOrder, 'o-1', orderPath('mark-delivered'), undefined, [ORDERS]],
    [
      'a shipment',
      useShipOrder,
      { orderId: 'o-1', trackingNumber: 'T1', carrier: 'DHL' },
      orderPath('ship'),
      { trackingNumber: 'T1', carrier: 'DHL' },
      [ORDERS],
    ],
    [
      'a refund of one line',
      useRefundOrder,
      { ...refund, reason: 'torn', variantId: 'v-1' },
      orderPath('refund'),
      { amountMinor: 1250, requestId: 'r-1', reason: 'torn', variantId: 'v-1' },
      [DETAIL, ORDERS, DASHBOARD],
    ],
    [
      'a refund with no reason or line',
      useRefundOrder,
      { ...refund, reason: '' },
      orderPath('refund'),
      { amountMinor: 1250, requestId: 'r-1' },
      [DETAIL, ORDERS, DASHBOARD],
    ],
    [
      'a stock adjustment',
      useAdjustStock,
      adjust,
      'POST /api/admin/inventory/v-1/adjust',
      { delta: -2, reason: 'damaged' },
      [PRODUCTS, STOCK],
    ],
    [
      'a new product',
      useCreateProduct,
      { product: { name: 'Scarf' } },
      'POST /api/admin/products',
      { name: 'Scarf' },
      [PRODUCTS],
    ],
    [
      'a product edit',
      useUpdateProduct,
      { id: 'p-1', data: { variants: [{ id: 'v-1', priceMinor: 999 }] } },
      'PATCH /api/admin/products/p-1',
      { variants: [{ id: 'v-1', priceMinor: 999 }] },
      [PRODUCTS],
    ],
    [
      'a publish',
      usePublishProduct,
      'p-1',
      'POST /api/admin/products/p-1/publish',
      undefined,
      [PRODUCTS],
    ],
    [
      'an unpublish',
      useUnpublishProduct,
      'p-1',
      'POST /api/admin/products/p-1/unpublish',
      undefined,
      [PRODUCTS],
    ],
    [
      'an archive',
      useArchiveProduct,
      'p-1',
      'POST /api/admin/products/p-1/archive',
      undefined,
      [PRODUCTS],
    ],
    [
      'a copy',
      useDuplicateProduct,
      'p-1',
      'POST /api/admin/products/p-1/duplicate',
      undefined,
      [PRODUCTS],
    ],
    ['a delete', useDeleteProduct, 'p-1', 'DELETE /api/admin/products/p-1', undefined, [PRODUCTS]],
  ]

  // Kills: a refund that drops its line, reason or request id; a payment's note or a tracking number lost on the way;
  // a list, or the dashboard where the row lists it, that keeps the old figures after the save; a save that refetches
  // the customers or another order, which it cannot change.
  it.each(SAVES)(
    '%s sends its fields once, leaves stale the views it changes and none it cannot',
    async (_name, useSave, input, request, body, stale) => {
      const save = open(useSave)
      await act(() => save.send(input))

      expect(sent.map(({ request, body }) => ({ request, body }))).toEqual([{ request, body }])
      expect(save.stale()).toEqual(expect.arrayContaining(stale))
      expect(save.stale()).not.toContainEqual(CUSTOMERS)
      expect(save.stale()).not.toContainEqual(OTHER_ORDER)
    },
  )

  // Kills: an order page that shows the old status after its own save, or loses the history it had read.
  it.each([
    ['a status move', useUpdateOrderStatus, { orderId: 'o-1', action: 'process' }],
    ['a cancel', useCancelOrder, { orderId: 'o-1' }],
    ['a payment', useMarkPaidOrder, { orderId: 'o-1' }],
    ['a delivery', useMarkDeliveredOrder, 'o-1'],
    ['a shipment', useShipOrder, { orderId: 'o-1', trackingNumber: 'T1', carrier: 'DHL' }],
  ] as Array<[string, () => Save, unknown]>)(
    '%s puts the answer in the open order and keeps its history',
    async (_name, useSave, input) => {
      const save = open(useSave)
      await act(() => save.send(input))
      expect(save.queryClient.getQueryData(DETAIL)).toEqual({ ...ORDER, history: ['placed'] })
    },
  )

  // Kills: an order moved elsewhere that the page goes on showing as it was after the server refused the save.
  it.each([
    ['a cancel', useCancelOrder, { orderId: 'o-1' }],
    ['a payment', useMarkPaidOrder, { orderId: 'o-1' }],
    ['a delivery', useMarkDeliveredOrder, 'o-1'],
    ['a shipment', useShipOrder, { orderId: 'o-1', trackingNumber: 'T1', carrier: 'DHL' }],
  ] as Array<[string, () => Save, unknown]>)(
    '%s the server refuses reads the open orders again and changes nothing shown',
    async (_name, useSave, input) => {
      status = 409
      const save = open(useSave)
      const before = save.queryClient.getQueryData(DETAIL)
      await act(() => save.send(input))
      expect(save.stale()).toEqual(expect.arrayContaining([DETAIL, OTHER_ORDER]))
      expect(save.stale()).not.toContainEqual(CUSTOMERS)
      expect(save.queryClient.getQueryData(DETAIL)).toBe(before)
    },
  )
})

describe('one key per intent', () => {
  // Kills: a double click that ships, delivers, records a payment or mails twice, each send under a key of its own; a
  // key kept after the answer, so the next save is answered with this one's.
  it.each([
    ['a payment', useMarkPaidOrder, { orderId: 'o-1' }],
    ['a delivery', useMarkDeliveredOrder, 'o-1'],
    ['a shipment', useShipOrder, { orderId: 'o-1', trackingNumber: 'T1', carrier: 'DHL' }],
    ['a resent confirmation', useResendConfirmation, { orderId: 'o-1' }],
  ] as Array<[string, () => Save, unknown]>)(
    '%s sent twice before it settles carries one key, and the next one another',
    async (_name, useSave, input) => {
      const save = open(useSave)
      await act(() => Promise.all([save.send(input), save.send(input)]))
      await act(() => save.send(input))

      const [first, second, next] = sent.map((s) => s.key)
      expect(sent).toHaveLength(3)
      expect(second).toBe(first)
      expect(next).not.toBe(first)
    },
  )

  // Kills: the caller's key dropped on the way, so a double click adjusts the stock or creates the product twice.
  it.each([
    ['a stock adjustment', useAdjustStock, { variantId: 'v-1', delta: 1, reason: 'manual' }],
    ['a new product', useCreateProduct, { product: { name: 'Scarf' } }],
    ['a product edit', useUpdateProduct, { id: 'p-1', data: { name: 'Scarf' } }],
  ] as Array<[string, () => Save, object]>)(
    '%s is sent under the key it was given',
    async (_name, useSave, input) => {
      const save = open(useSave)
      await act(() => save.send({ ...input, idempotencyKey: 'intent-1' }))
      expect(sent.map((s) => s.key)).toEqual(['intent-1'])
    },
  )
})
