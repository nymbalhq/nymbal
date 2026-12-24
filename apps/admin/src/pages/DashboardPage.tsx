import { useNavigate } from 'react-router'
import { ShoppingBag, DollarSign, Package, AlertTriangle, TrendingUp, Bot } from 'lucide-react'
import { Skeleton } from '@/components/ui/skeleton'
import { OrderStatusBadge } from '@/components/orders/OrderStatusBadge'
import { EmptyState } from '@/components/common/EmptyState'
import { useDashboard } from '@/hooks/useDashboard'
import { useMailHealth } from '@/hooks/useMailHealth'
import { useMe } from '@/hooks/useMe'
import { useEventTicker } from '@/realtime/handlers'
import { formatMoney, formatMoneyCompact } from '@/lib/money'
import { formatRelative } from '@/lib/dates'
import { tid } from '@/lib/testid'
import { cn } from '@/lib/utils'
import type { AgentSurfaceCapabilities, Order } from '@nymbalhq/types'
import type { AgentsDashboard, InventoryRow } from '@/types'
import { urlPath } from '@/lib/url-path'

/** Live only while the realtime stream is confirmed, as the top bar's badge. */
function LiveIndicator() {
  const connected = useEventTicker((s) => s.connected)
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider',
        connected
          ? 'bg-green-50 border-green-200 text-green-600'
          : 'bg-zinc-50 border-zinc-200 text-zinc-500',
      )}
      data-testid={tid('dashboard', 'live')}
      data-state={connected ? 'live' : 'offline'}
    >
      <span className="relative flex h-1.5 w-1.5">
        {connected && (
          <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-green-400 opacity-75" />
        )}
        <span
          className={cn(
            'relative inline-flex h-1.5 w-1.5 rounded-full',
            connected ? 'bg-green-500' : 'bg-zinc-300',
          )}
        />
      </span>
      {connected ? 'Live' : 'Offline'}
    </span>
  )
}

interface StatCardProps {
  icon: React.ReactNode
  label: string
  value: string
  subtext?: string | undefined
  loading?: boolean | undefined
  color?: 'blue' | 'green' | 'violet' | undefined
  valueTestId?: string | undefined
  /** The money the value shows, as data-minor and data-currency on the value. */
  valueMoney?: { minor: number; currency: string } | undefined
  children?: React.ReactNode
}

function StatCard({
  icon,
  label,
  value,
  subtext,
  loading,
  color = 'blue',
  valueTestId,
  valueMoney,
  children,
}: StatCardProps) {
  const colors = {
    blue: 'bg-blue-50 text-blue-600',
    green: 'bg-green-50 text-green-600',
    violet: 'bg-violet-50 text-violet-600',
  }

  return (
    <div className="rounded-lg border border-zinc-200 bg-white p-5">
      <div className="flex items-start justify-between mb-3">
        <div className={cn('flex h-9 w-9 items-center justify-center rounded-lg', colors[color])}>
          {icon}
        </div>
        <TrendingUp className="h-4 w-4 text-zinc-300" />
      </div>
      {loading ? (
        <>
          <Skeleton className="h-7 w-24 mb-1" />
          <Skeleton className="h-3.5 w-16" />
        </>
      ) : (
        <>
          <p
            className="text-2xl font-semibold font-mono text-zinc-900"
            data-testid={valueTestId}
            data-minor={valueMoney?.minor}
            data-currency={valueMoney?.currency}
          >
            {value}
          </p>
          <p className="mt-0.5 text-xs text-zinc-500">{label}</p>
          {subtext && <p className="mt-1 text-[11px] text-zinc-400">{subtext}</p>}
          {children}
        </>
      )}
    </div>
  )
}

/** What an agent can do through a surface, as the operator reads it. */
function capabilityLabels({ search, lookup, checkout }: AgentSurfaceCapabilities): string[] {
  return [
    ...(search ? ['search'] : []),
    ...(lookup ? ['lookup'] : []),
    ...(checkout === 'none' ? [] : [`checkout ${checkout}`]),
  ]
}

/** The agent orders of the last 30 days and the agent surfaces that are on; it reads, it changes nothing. */
function AgentsCard({
  agents,
  loading,
}: {
  agents: AgentsDashboard | undefined
  loading: boolean
}) {
  return (
    <div
      className="rounded-lg border border-zinc-200 bg-white p-5"
      data-testid={tid('dashboard', 'agents')}
    >
      <div className="mb-3 flex items-center gap-2">
        <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-amber-50 text-amber-600">
          <Bot className="h-4.5 w-4.5" />
        </div>
        <div>
          <h2 className="text-sm font-semibold text-zinc-900">Agents</h2>
          <p className="text-xs text-zinc-500">Orders shopping agents brought, last 30 days</p>
        </div>
      </div>
      {loading || agents === undefined ? (
        <Skeleton className="h-16 w-full" />
      ) : (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <div>
            <p
              className="text-2xl font-semibold font-mono text-zinc-900"
              data-testid={tid('dashboard', 'agents', 'orders')}
            >
              {agents.orders.count}
            </p>
            <p className="mt-0.5 text-xs text-zinc-500">Agent orders</p>
            <p
              className="mt-2 font-mono text-sm text-zinc-900"
              data-testid={tid('dashboard', 'agents', 'revenue')}
              data-minor={agents.orders.revenueMinor}
            >
              {formatMoney(agents.orders.revenueMinor, agents.currency)}
            </p>
            <p className="mt-0.5 text-xs text-zinc-500">Revenue</p>
          </div>
          <div className="min-w-0">
            <h3 className="mb-1 text-[10px] font-medium uppercase tracking-wider text-zinc-400">
              By agent
            </h3>
            {agents.bySource.length === 0 ? (
              <p className="text-xs text-zinc-500">No agent orders yet</p>
            ) : (
              <ul className="space-y-1 text-xs">
                {agents.bySource.map((row) => (
                  <li
                    key={row.source}
                    className="flex justify-between gap-2"
                    data-testid={tid('dashboard', 'agents', 'source')}
                    data-source={row.source}
                    data-count={row.count}
                    data-minor={row.revenueMinor}
                  >
                    <span className="truncate text-zinc-700">
                      {row.source.slice('agent:'.length)}
                    </span>
                    <span className="shrink-0 font-mono text-zinc-500">
                      {row.count} · {formatMoney(row.revenueMinor, agents.currency)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="min-w-0">
            <h3 className="mb-1 text-[10px] font-medium uppercase tracking-wider text-zinc-400">
              Surfaces
            </h3>
            <ul className="space-y-1 text-xs text-zinc-700">
              {agents.surfaces.map((surface) => (
                <li
                  key={surface.name}
                  data-testid={tid('dashboard', 'agents', 'surface', surface.name)}
                >
                  <span className="font-medium uppercase">{surface.name}</span>:{' '}
                  {capabilityLabels(surface.capabilities).join(', ')}
                </li>
              ))}
              <li>
                <span className="font-medium uppercase">MCP</span>:{' '}
                {agents.mcp.enabled ? `on, ${agents.mcp.writes}` : 'off'}
              </li>
            </ul>
            {agents.profilePath !== null && (
              <a
                href={agents.profilePath}
                className="mt-2 inline-block text-xs font-medium text-blue-600 hover:text-blue-700"
              >
                Agent profile →
              </a>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

export function DashboardPage() {
  const { data: me } = useMe()
  const { data, isLoading } = useDashboard()
  const { data: mailHealth } = useMailHealth()
  const navigate = useNavigate()
  const today = data?.today
  const sales = today?.money[0]

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-lg font-semibold text-zinc-900">{me?.storeName ?? 'Dashboard'}</h1>
          <p className="text-sm text-zinc-500">
            {today ? `Today in ${today.timezone}` : 'Today'}
          </p>
        </div>
        <LiveIndicator />
      </div>

      {mailHealth?.warning != null && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800"
          data-testid={tid('dashboard', 'mail-warning')}
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <p>{mailHealth.warning}</p>
        </div>
      )}

      {/* Stats */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <StatCard
          icon={<ShoppingBag className="h-4.5 w-4.5" />}
          label="Paid orders today"
          value={String(today?.paidOrders ?? 0)}
          loading={isLoading}
          color="blue"
          valueTestId={tid('dashboard', 'today', 'paid-orders')}
        />
        <StatCard
          icon={<DollarSign className="h-4.5 w-4.5" />}
          label="Sales today"
          value={sales ? formatMoneyCompact(sales.netCapturedMinor, sales.currency) : '—'}
          subtext={sales ? formatMoney(sales.netCapturedMinor, sales.currency) : undefined}
          loading={isLoading}
          color="green"
          valueTestId={tid('dashboard', 'today', 'sales')}
          valueMoney={sales && { minor: sales.netCapturedMinor, currency: sales.currency }}
        >
          {today && today.money.length > 1 && (
            <ul className="mt-2 space-y-0.5 font-mono text-xs text-zinc-600">
              {today.money.slice(1).map((row) => (
                <li
                  key={row.currency}
                  data-testid={tid('dashboard', 'today', 'sales-other')}
                  data-currency={row.currency}
                  data-minor={row.netCapturedMinor}
                >
                  {formatMoney(row.netCapturedMinor, row.currency)}
                </li>
              ))}
            </ul>
          )}
        </StatCard>
        <StatCard
          icon={<Package className="h-4.5 w-4.5" />}
          label="Items sold today"
          value={String(today?.units ?? 0)}
          loading={isLoading}
          color="violet"
          valueTestId={tid('dashboard', 'today', 'items')}
        />
      </div>

      <AgentsCard agents={data?.agents} loading={isLoading} />

      {/* Two-column layout */}
      <div className="grid grid-cols-1 gap-5 md:grid-cols-3">
        {/* Recent orders (2/3 width) */}
        <div className="md:col-span-2">
          <div className="rounded-lg border border-zinc-200 bg-white overflow-hidden">
            <div className="flex items-center justify-between border-b border-zinc-100 px-4 py-3">
              <h2 className="text-sm font-semibold text-zinc-900">Recent Orders</h2>
              <button
                onClick={() => navigate('/orders')}
                className="text-xs text-blue-600 hover:text-blue-700 font-medium"
              >
                View all →
              </button>
            </div>
            {isLoading ? (
              <div className="p-4 space-y-2">
                {Array.from({ length: 5 }).map((_, i) => (
                  <Skeleton key={i} className="h-11 w-full" />
                ))}
              </div>
            ) : !data?.recentOrders?.length ? (
              <EmptyState
                icon={<ShoppingBag className="h-5 w-5" />}
                title="No orders yet"
                description="Orders will appear here as they come in."
              />
            ) : (
              <div
                className="overflow-x-auto"
                role="region"
                tabIndex={0}
                aria-label="Recent orders"
                data-testid={tid('dashboard', 'recent-orders')}
              >
                <table className="w-full text-sm">
                  <thead className="border-b border-zinc-100">
                    <tr>
                      <th className="px-4 py-2.5 text-left text-[10px] font-medium uppercase tracking-wider text-zinc-400">
                        Order
                      </th>
                      <th className="px-4 py-2.5 text-left text-[10px] font-medium uppercase tracking-wider text-zinc-400">
                        Customer
                      </th>
                      <th className="px-4 py-2.5 text-left text-[10px] font-medium uppercase tracking-wider text-zinc-400">
                        Status
                      </th>
                      <th className="px-4 py-2.5 text-right text-[10px] font-medium uppercase tracking-wider text-zinc-400">
                        Total
                      </th>
                      <th className="px-4 py-2.5 text-right text-[10px] font-medium uppercase tracking-wider text-zinc-400">
                        Time
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.recentOrders.map((order: Order) => (
                      <tr
                        key={order.id}
                        className="cursor-pointer border-b border-zinc-50 last:border-0 hover:bg-zinc-50 transition-colors"
                        onClick={() => navigate(urlPath`/orders/${order.orderNumber}`)}
                      >
                        <td className="px-4 py-2.5">
                          <span className="font-mono text-sm font-medium text-blue-600">
                            #{order.orderNumber}
                          </span>
                        </td>
                        <td className="px-4 py-2.5 text-zinc-600 truncate max-w-[160px]">
                          {order.email}
                        </td>
                        <td className="px-4 py-2.5">
                          <OrderStatusBadge status={order.status} size="sm" />
                        </td>
                        <td className="px-4 py-2.5 text-right font-mono text-sm text-zinc-700">
                          {formatMoney(order.totalMinor, order.currency)}
                        </td>
                        <td className="px-4 py-2.5 text-right text-xs text-zinc-400">
                          {formatRelative(order.createdAt)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>

        {/* Low stock (1/3 width) */}
        <div>
          <div className="rounded-lg border border-zinc-200 bg-white overflow-hidden">
            <div className="flex items-center justify-between border-b border-zinc-100 px-4 py-3">
              <div className="flex items-center gap-2">
                <h2 className="text-sm font-semibold text-zinc-900">Low Stock</h2>
                {data?.lowStock && data.lowStock.length > 0 && (
                  <span className="rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700">
                    {data.lowStock.length}
                  </span>
                )}
              </div>
              <button
                onClick={() => navigate('/inventory')}
                className="text-xs text-blue-600 hover:text-blue-700 font-medium"
              >
                Manage →
              </button>
            </div>

            {isLoading ? (
              <div className="p-4 space-y-2">
                {Array.from({ length: 4 }).map((_, i) => (
                  <Skeleton key={i} className="h-10 w-full" />
                ))}
              </div>
            ) : !data?.lowStock?.length ? (
              <div className="p-6 text-center">
                <div className="mx-auto mb-2 flex h-8 w-8 items-center justify-center rounded-full bg-green-50">
                  <AlertTriangle className="h-4 w-4 text-green-500" />
                </div>
                <p className="text-xs text-zinc-500">All stock levels are healthy</p>
              </div>
            ) : (
              <div className="divide-y divide-zinc-50">
                {data.lowStock.map((row: InventoryRow) => (
                  <div
                    key={row.variantId}
                    className="flex items-center justify-between px-4 py-3 cursor-pointer hover:bg-zinc-50 transition-colors"
                    onClick={() => navigate('/inventory')}
                  >
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-xs font-medium text-zinc-700">
                        {row.productName}
                      </p>
                      <p className="font-mono text-[10px] text-zinc-400">{row.sku}</p>
                    </div>
                    <div className="ml-3 text-right">
                      <span
                        className={cn(
                          'font-mono text-sm font-semibold',
                          row.status === 'out_of_stock' ? 'text-red-600' : 'text-amber-600',
                        )}
                      >
                        {row.stock}
                      </span>
                      <p className="text-[10px] text-zinc-400">/{row.threshold}</p>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
