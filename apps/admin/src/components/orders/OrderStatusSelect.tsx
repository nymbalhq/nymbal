import { useState, type KeyboardEvent } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { ShipOrderDialog } from '@/components/orders/ShipOrderDialog'
import { useMarkPaidOrder, useUpdateOrderStatus } from '@/hooks/useOrders'
import { ApiError } from '@/lib/api'
import { fulfilmentMoves } from '@nymbalhq/types'
import type { OrderStatus, PaymentState } from '@nymbalhq/types'
import { tid } from '@/lib/testid'
import { cn } from '@/lib/utils'

interface OrderStatusSelectProps {
  orderId: string
  currentStatus: OrderStatus
  orderNumber: string
  /** What the order captured: a paid order is refunded through the refund dialog, never cancelled. */
  capturedMinor: number
  /** Where the order's money stands: a fully refunded order takes no further fulfilment work. */
  paymentState: PaymentState
}

/** The select's value for recording a payment taken outside the store (mark-paid), which confirms a pending order. */
const RECORD_PAYMENT = 'record-payment'

const STATUS_LABELS: Record<OrderStatus, string> = {
  pending: 'Pending',
  confirmed: 'Confirmed',
  processing: 'Processing',
  shipped: 'Shipped',
  delivered: 'Delivered',
  cancelled: 'Cancelled',
}

const ACTION_MAP: Partial<Record<OrderStatus, string>> = {
  confirmed: 'confirm',
  processing: 'process',
  delivered: 'mark-delivered',
  cancelled: 'cancel',
}

/**
 * The moves the select offers: refunds go through the refund dialog, only money confirms an order (Record payment),
 * and an order that captured anything is never cancelled.
 */
function offeredStatuses(
  currentStatus: OrderStatus,
  capturedMinor: number,
  payment: PaymentState,
): OrderStatus[] {
  return fulfilmentMoves(currentStatus, payment).filter(
    (status) => status !== 'confirmed' && !(status === 'cancelled' && capturedMinor > 0),
  )
}

/**
 * A printable key on the closed trigger would go to Radix typeahead, which picks the matching option and so posts a
 * move. Its default is prevented so Radix skips it, and it still reaches the page shortcuts. Space opens the list;
 * modified keys are the browser's.
 */
function blockTypeahead(e: KeyboardEvent<HTMLButtonElement>) {
  if (e.key.length === 1 && e.key !== ' ' && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault()
  }
}

export function OrderStatusSelect({
  orderId,
  currentStatus,
  orderNumber,
  capturedMinor,
  paymentState,
}: OrderStatusSelectProps) {
  const queryClient = useQueryClient()
  const { mutateAsync: updateStatus, isPending: isUpdating } = useUpdateOrderStatus()
  const { mutateAsync: markPaid, isPending: isRecording } = useMarkPaidOrder()
  const [optimisticStatus, setOptimisticStatus] = useState<OrderStatus | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const [shipping, setShipping] = useState(false)
  const [settledStatus, setSettledStatus] = useState(currentStatus)

  // The order's status arriving, from this move or from elsewhere, ends what the select was showing in its place.
  if (settledStatus !== currentStatus) {
    setSettledStatus(currentStatus)
    setOptimisticStatus(null)
  }

  const nextStatuses = offeredStatuses(currentStatus, capturedMinor, paymentState)
  const canRecordPayment = currentStatus === 'pending' && capturedMinor === 0
  const displayStatus = optimisticStatus ?? currentStatus
  const isPending = isUpdating || isRecording
  const terminal = nextStatuses.length === 0 && !canRecordPayment

  const handleChange = async (value: string) => {
    setFailure(null)
    // Shipping needs a carrier and tracking number: the dialog asks for them and posts.
    if (value === 'shipped') {
      setShipping(true)
      return
    }
    const newStatus = value === RECORD_PAYMENT ? 'confirmed' : (value as OrderStatus)
    setOptimisticStatus(newStatus)

    try {
      if (value === RECORD_PAYMENT) await markPaid({ orderId })
      else await updateStatus({ orderId, action: ACTION_MAP[newStatus] ?? newStatus })
    } catch (err) {
      setFailure(err instanceof ApiError ? err.message : 'The status could not be changed.')
      setOptimisticStatus(null)
      queryClient.invalidateQueries({ queryKey: ['orders', 'detail', orderNumber] })
    }
  }

  // The error and the ship dialog outlive the select: a refusal's refetch can show an order with no moves left.
  return (
    <>
      {terminal ? (
        <span className="text-sm text-zinc-500 font-medium capitalize">
          {STATUS_LABELS[currentStatus]}
        </span>
      ) : (
        <Select
          value={displayStatus}
          onValueChange={(v) => void handleChange(v)}
          disabled={isPending}
        >
          <SelectTrigger
            className={cn('w-44 h-8 text-xs', isPending && 'opacity-50')}
            aria-label="Order status"
            onKeyDown={blockTypeahead}
            data-testid={tid('order', 'status-select')}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem
              value={currentStatus}
              disabled
              data-testid={tid('order', 'status-option', currentStatus)}
            >
              {STATUS_LABELS[currentStatus]} (current)
            </SelectItem>
            {canRecordPayment && (
              <SelectItem
                value={RECORD_PAYMENT}
                data-testid={tid('order', 'status-option', RECORD_PAYMENT)}
              >
                Record payment
              </SelectItem>
            )}
            {nextStatuses.map((status) => (
              <SelectItem
                key={status}
                value={status}
                data-testid={tid('order', 'status-option', status)}
              >
                {STATUS_LABELS[status]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
      {failure && (
        <span
          role="alert"
          className="text-xs text-red-600"
          data-testid={tid('order', 'status-error')}
        >
          {failure}
        </span>
      )}
      <ShipOrderDialog
        orderId={orderId}
        orderNumber={orderNumber}
        open={shipping}
        onOpenChange={setShipping}
      />
    </>
  )
}
