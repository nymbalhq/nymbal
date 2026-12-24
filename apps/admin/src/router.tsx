import { createBrowserRouter, redirect, type LoaderFunctionArgs } from 'react-router'
import { isAuthenticated, onSessionLost, restoreSession } from '@/lib/auth'
import { forgetSession } from '@/lib/forget-session'
import { ADMIN_BASE, signInPath } from '@/lib/sign-in-target'
import { AdminLayout } from '@/components/layout/AdminLayout'
import { LoginPage } from '@/pages/LoginPage'
import { DashboardPage } from '@/pages/DashboardPage'
import { OrdersListPage, ordersListHandle } from '@/pages/OrdersListPage'
import { OrderDetailPage, orderDetailHandle } from '@/pages/OrderDetailPage'
import { ProductsListPage, productsListHandle } from '@/pages/ProductsListPage'
import { ProductEditPage, productEditHandle, productNewHandle } from '@/pages/ProductEditPage'
import { CategoriesPage, categoriesHandle } from '@/pages/CategoriesPage'
import { PromotionsPage, promotionsHandle } from '@/pages/PromotionsPage'
import { InventoryPage, inventoryHandle } from '@/pages/InventoryPage'
import { CustomersListPage, customersListHandle } from '@/pages/CustomersListPage'
import { CustomerDetailPage, customerDetailHandle } from '@/pages/CustomerDetailPage'
import { SettingsPage, settingsHandle } from '@/pages/SettingsPage'
import { ReviewsPage, reviewsHandle } from '@/pages/ReviewsPage'
import { ReportsPage, reportsHandle } from '@/pages/ReportsPage'
import { HeartbeatPage, heartbeatHandle } from '@/pages/HeartbeatPage'
import { ActivityPage, activityHandle } from '@/pages/ActivityPage'
import { InboxPage, inboxHandle } from '@/pages/InboxPage'
import { NotFoundPage } from '@/pages/NotFoundPage'
import { PageCrashedPage } from '@/pages/PageCrashedPage'

let restoreAttempt: Promise<boolean> | null = null

/**
 * The first protected route waits for one session restore from the refresh cookie before it renders; afterwards only
 * the token in memory counts, so a logout or a lost session is not restored behind the merchant's back.
 */
async function authLoader({ request }: LoaderFunctionArgs) {
  if (isAuthenticated()) return null
  restoreAttempt ??= restoreSession()
  await restoreAttempt
  return isAuthenticated() ? null : redirect(signInPath(new URL(request.url)))
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const router: ReturnType<typeof createBrowserRouter> = createBrowserRouter(
  [
    {
      path: '/login',
      element: <LoginPage />,
      errorElement: <PageCrashedPage />,
    },
    {
      path: '/',
      element: <AdminLayout />,
      errorElement: <PageCrashedPage />,
      // Nothing while the first session restore runs, as before; without it the router logs a warning at every load.
      hydrateFallbackElement: <></>,
      loader: authLoader,
      handle: { breadcrumb: () => null },
      children: [
        {
          index: true,
          element: <DashboardPage />,
          handle: { breadcrumb: () => 'Dashboard' },
        },
        {
          path: 'orders',
          handle: ordersListHandle,
          children: [
            {
              index: true,
              element: <OrdersListPage />,
            },
            {
              path: ':orderNumber',
              element: <OrderDetailPage />,
              handle: orderDetailHandle,
            },
          ],
        },
        {
          path: 'products',
          handle: productsListHandle,
          children: [
            {
              index: true,
              element: <ProductsListPage />,
            },
            {
              path: 'new',
              element: <ProductEditPage />,
              handle: productNewHandle,
            },
            {
              path: ':slug',
              element: <ProductEditPage />,
              handle: productEditHandle,
            },
          ],
        },
        {
          path: 'categories',
          element: <CategoriesPage />,
          handle: categoriesHandle,
        },
        {
          path: 'promotions',
          element: <PromotionsPage />,
          handle: promotionsHandle,
        },
        {
          path: 'inventory',
          element: <InventoryPage />,
          handle: inventoryHandle,
        },
        {
          path: 'customers',
          handle: customersListHandle,
          children: [
            {
              index: true,
              element: <CustomersListPage />,
            },
            {
              path: ':id',
              element: <CustomerDetailPage />,
              handle: customerDetailHandle,
            },
          ],
        },
        {
          path: 'reviews',
          element: <ReviewsPage />,
          handle: reviewsHandle,
        },
        {
          path: 'reports',
          element: <ReportsPage />,
          handle: reportsHandle,
        },
        {
          path: 'heartbeat',
          element: <HeartbeatPage />,
          handle: heartbeatHandle,
        },
        {
          path: 'activity',
          element: <ActivityPage />,
          handle: activityHandle,
        },
        {
          path: 'inbox',
          element: <InboxPage />,
          handle: inboxHandle,
        },
        {
          path: 'settings',
          element: <SettingsPage />,
          handle: settingsHandle,
        },
        {
          path: '*',
          element: <NotFoundPage />,
        },
      ],
    },
  ],
  {
    basename: ADMIN_BASE,
  },
)

onSessionLost(() => {
  forgetSession()
  void router.navigate(signInPath(router.state.location))
})
