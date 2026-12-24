import { NavLink } from 'react-router-dom'
import {
  LayoutDashboard,
  ShoppingBag,
  Package,
  FolderTree,
  Tag,
  Boxes,
  Users,
  MessageSquare,
  BarChart3,
  HeartPulse,
  History,
  Inbox,
  Settings,
  LogOut,
  Loader2,
} from 'lucide-react'
import { useMe } from '@/hooks/useMe'
import { useAuth } from '@/hooks/useAuth'
import { usePendingOrderCount } from '@/hooks/useOrders'
import { usePendingProposalCount } from '@/hooks/useProposals'
import { tid } from '@/lib/testid'
import { cn } from '@/lib/utils'

// Paths are relative to the router basename (/admin)
const navItems = [
  { to: '/', label: 'Dashboard', icon: LayoutDashboard, end: true },
  { to: '/orders', label: 'Orders', icon: ShoppingBag, end: false },
  { to: '/products', label: 'Products', icon: Package, end: false },
  { to: '/categories', label: 'Categories', icon: FolderTree, end: false },
  { to: '/promotions', label: 'Promotions', icon: Tag, end: false },
  { to: '/inventory', label: 'Inventory', icon: Boxes, end: false },
  { to: '/customers', label: 'Customers', icon: Users, end: false },
  { to: '/reviews', label: 'Reviews', icon: MessageSquare, end: false },
  { to: '/reports', label: 'Reports', icon: BarChart3, end: false },
  { to: '/heartbeat', label: 'Heartbeat', icon: HeartPulse, end: false },
  { to: '/activity', label: 'Activity', icon: History, end: false },
  { to: '/inbox', label: 'Inbox', icon: Inbox, end: false },
  { to: '/settings', label: 'Settings', icon: Settings, end: false },
]

function PendingOrdersBadge() {
  const { data: total } = usePendingOrderCount()
  if (total === undefined || total === 0) return null
  // The space is its own text node: an accessible name trims each element's text, so "Orders" and the count would join.
  return (
    <>
      {' '}
      <span
        aria-hidden="true"
        className="ml-auto flex h-4 min-w-4 items-center justify-center rounded-full bg-blue-500/20 px-1 text-[10px] font-semibold text-blue-400"
        data-testid={tid('orders', 'pending', 'count')}
      >
        {total > 99 ? '99+' : String(total)}
      </span>
      <span className="sr-only">{total} pending</span>
    </>
  )
}

function PendingProposalsBadge() {
  const { data: pending } = usePendingProposalCount()
  if (pending === undefined || pending === 0) return null
  return (
    <span
      className="ml-auto flex h-4 min-w-4 items-center justify-center rounded-full bg-amber-500/20 px-1 text-[10px] font-semibold text-amber-400"
      data-testid={tid('inbox', 'count')}
    >
      {pending}
    </span>
  )
}

interface SidebarProps {
  /** Below md: whether the off-canvas sidebar is shown. */
  open: boolean
  onClose: () => void
}

export function Sidebar({ open, onClose }: SidebarProps) {
  const { data: me } = useMe()
  const { logout } = useAuth()

  const handleLogout = () => {
    void logout()
  }

  return (
    <aside
      id="admin-sidebar"
      data-testid={tid('sidebar')}
      data-state={open ? 'open' : 'closed'}
      className={cn(
        'fixed inset-y-0 left-0 z-50 flex w-60 flex-col bg-zinc-950 transition-transform duration-150 md:visible md:translate-x-0',
        open ? 'visible translate-x-0' : 'invisible -translate-x-full',
      )}
    >
      {/* Logo */}
      <div className="flex h-14 items-center border-b border-zinc-800/60 px-4">
        <div className="flex items-center gap-2">
          <div className="flex h-7 w-7 items-center justify-center rounded-md bg-blue-600">
            <span className="text-xs font-bold text-white">N</span>
          </div>
          <span className="text-sm font-bold tracking-widest text-zinc-100 uppercase">Nymbal</span>
        </div>
        {me?.storeName && (
          <span className="ml-2 truncate text-[10px] font-medium text-zinc-500 border-l border-zinc-700 pl-2">
            {me.storeName}
          </span>
        )}
      </div>

      {/* Nav */}
      <nav className="flex-1 overflow-y-auto py-3 px-2">
        <ul className="space-y-0.5">
          {navItems.map((item) => (
            <li key={item.to}>
              <NavLink
                to={item.to}
                end={item.end}
                data-testid={tid('nav', item.label.toLowerCase())}
                onClick={onClose}
                className={({ isActive }) =>
                  cn(
                    'flex items-center gap-3 rounded-md px-3 py-2.5 text-sm font-medium transition-all duration-100',
                    isActive
                      ? 'border-l-2 border-blue-500 bg-blue-600/10 pl-[10px] text-blue-400'
                      : 'text-zinc-400 hover:bg-zinc-800/50 hover:text-zinc-200',
                  )
                }
              >
                {({ isActive }) => (
                  <>
                    <item.icon
                      className={cn(
                        'h-4 w-4 shrink-0',
                        isActive ? 'text-blue-400' : 'text-zinc-500',
                      )}
                    />
                    <span>{item.label}</span>
                    {item.label === 'Orders' && <PendingOrdersBadge />}
                    {item.label === 'Inbox' && <PendingProposalsBadge />}
                  </>
                )}
              </NavLink>
            </li>
          ))}
        </ul>
      </nav>

      {/* Divider */}
      <div className="border-t border-zinc-800/60" />

      {/* User section */}
      <div className="p-3">
        <div className="flex items-center gap-3 rounded-md px-3 py-2.5">
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-zinc-700 text-xs font-semibold text-zinc-300">
            {me ? (
              me.userId.slice(0, 2).toUpperCase()
            ) : (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            )}
          </div>
          <div className="min-w-0 flex-1">
            <p className="truncate text-xs font-medium text-zinc-300">
              {me?.storeName ?? 'Loading...'}
            </p>
            <p className="truncate text-[10px] text-zinc-500 capitalize">{me?.environment ?? ''}</p>
          </div>
          <button
            onClick={handleLogout}
            className="rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-300 transition-colors"
            title="Sign out"
          >
            <LogOut className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
    </aside>
  )
}
