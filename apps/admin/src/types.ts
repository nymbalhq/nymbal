// Admin-only view shapes. Every shape the admin shares with the kernel is imported from @nymbalhq/types.
import type {
  AgentSurfaceCapabilities,
  Customer,
  Order,
  OrderHistoryEntry,
  OrderPayment,
  OrderRefund,
  StockStatus,
  TodayFigures,
  VariantOption,
} from '@nymbalhq/types'

/** An order as the admin API answers it: with what was actually paid and refunded. */
export interface AdminOrder extends Order {
  payment: OrderPayment
}

export interface OrderWithHistory extends AdminOrder {
  history: OrderHistoryEntry[]
}

/** POST /api/admin/orders/:id/refund */
export interface RefundAnswer {
  order: Order
  payment: OrderPayment
  refund: OrderRefund
}

/** POST /api/admin/orders/:id/resend-confirmation: the email is queued, not yet sent. */
export interface ResendConfirmationAnswer {
  orderId: string
  orderNumber: string
  email: string
}

export interface CustomerStats {
  orderCount: number
  lifetimeRevenueMinor: number
  avgOrderValueMinor: number
  firstOrderAt: string | null
  lastOrderAt: string | null
}

export interface InventoryRow {
  variantId: string
  productId: string
  productName: string
  sku: string
  options: VariantOption[]
  stock: number
  threshold: number
  status: StockStatus
  updatedAt: string
}

export interface NoteEntry {
  body: string
  actor: string
  at: string
}

export interface AdminMe {
  userId: string
  roles: string[]
  storeName: string
  environment: string
  /** The store's currency, which product prices and customer totals are in. */
  currency: string
}

export interface DashboardStats {
  today: TodayFigures
  recentOrders: Order[]
  lowStock: InventoryRow[]
  agents: AgentsDashboard
}

/** The dashboard's Agents tile: the agent surfaces on, and the agent orders since `since` (the last 30 days). */
export interface AgentsDashboard {
  since: string
  /** The store's currency, which the tile's money is formatted in. */
  currency: string
  surfaces: Array<{ name: 'ucp'; capabilities: AgentSurfaceCapabilities }>
  mcp: { enabled: boolean; writes: 'proposal' | 'apply' }
  profilePath: '/.well-known/ucp' | null
  orders: { count: number; revenueMinor: number }
  /** At most five agents, the most revenue first. */
  bySource: Array<{ source: `agent:${string}`; count: number; revenueMinor: number }>
}

export interface BellNotification {
  id: string
  type: 'info' | 'warning' | 'error'
  title: string
  message: string
  at: string
  read: boolean
}

// API response shapes — matches POST /api/auth/login envelope
// (refresh token travels via httpOnly cookie, not the body)
export interface LoginResponse {
  data: {
    customer: Customer
    accessToken: string
    expiresIn: number
  }
}

/** A discount code as `GET /api/admin/promotions` answers it: amounts in minor units, a percent in basis points. */
export interface AdminPromotion {
  id: string
  code: string
  kind: 'percent' | 'fixed'
  percentBps: number | null
  amountOffMinor: number | null
  currency: string | null
  minimumSubtotalMinor: number | null
  expiresAt: string | null
  usageCap: number | null
  active: boolean
  createdAt: string
  updatedAt: string
  /** Redemptions whose order is not cancelled. */
  usedCount: number
}
