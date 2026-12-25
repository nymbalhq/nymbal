import type { HttpAdapter } from '@nymbalhq/types'
import type { NymbalConfig } from '@nymbalhq/config'
import type { ServiceRegistry } from '../services/index.js'
import type { Repositories } from '../repositories/index.js'
import type { AdapterRegistry } from '../adapters/registry.js'
import type { EventPublisher } from '../events/publisher.js'
import type { DeclaredSlot } from '../settings/load.js'
import { registerAdminMeRoute } from './admin-me.js'
import { registerAdminAdminsRoutes } from './admin-admins.js'
import { registerAdminDashboardRoute } from './admin-dashboard.js'
import { registerAdminReportsRoute } from './admin-reports.js'
import { registerAdminOrdersRoutes } from './admin-orders.js'
import { registerAdminProductsRoutes } from './admin-products.js'
import { registerAdminInventoryRoutes } from './admin-inventory.js'
import { registerAdminCustomersRoutes } from './admin-customers.js'
import { registerAdminMailHealthRoute } from './admin-mail-health.js'
import { registerAdminSearchRoute } from './admin-search.js'
import { registerAdminReviewsRoutes } from './admin-reviews.js'
import { registerAdminPromotionsRoutes } from './admin-promotions.js'
import { registerAdminCategoriesRoutes } from './admin-categories.js'
import { registerAdminSettingsRoutes } from './admin-settings.js'
import { registerAdminHeartbeatRoutes } from './admin-heartbeat.js'
import type { Notifier } from '../notifications/notifier.js'
import { createHistoryReader } from '../history/read.js'

export interface RegisterAdminRoutesDeps {
  config: NymbalConfig
  services: ServiceRegistry
  repos: Repositories
  adapters: AdapterRegistry
  publisher: EventPublisher
  settingsSlots: readonly DeclaredSlot[]
  notifier: Notifier
}

export function registerAdminRoutes(adapter: HttpAdapter, deps: RegisterAdminRoutesDeps): void {
  const { config, services, repos, adapters } = deps
  const history = createHistoryReader({
    eventLog: repos.eventLog,
    auditEntries: repos.auditEntry,
    retentionDays: config.events.retentionDays,
  })

  registerAdminMeRoute(adapter, { config })
  registerAdminDashboardRoute(adapter, { repos, config })
  registerAdminReportsRoute(adapter, { repos, config })
  registerAdminHeartbeatRoutes(adapter, { config, repos, notifier: deps.notifier })
  registerAdminOrdersRoutes(adapter, {
    order: services.order,
    checkout: services.checkout,
    refund: services.refund,
    repos,
    history,
    publisher: deps.publisher,
  })
  registerAdminProductsRoutes(adapter, {
    product: services.product,
    ai: adapters.ai,
    history,
    category: services.category,
  })
  registerAdminInventoryRoutes(adapter, {
    inventory: services.inventory,
    product: services.product,
    repos,
  })
  registerAdminCustomersRoutes(adapter, {
    order: services.order,
    customer: services.customer,
    auth: services.auth,
    repos,
    history,
  })
  registerAdminMailHealthRoute(adapter, {
    config,
    repos,
    auth: services.auth,
    email: adapters.email,
  })
  registerAdminSearchRoute(adapter, {
    order: services.order,
    product: services.product,
    repos,
  })
  registerAdminReviewsRoutes(adapter, {
    reviewsAdapter: adapters.reviews,
    reviewRepo: repos.review,
    productRepo: repos.product,
  })
  registerAdminPromotionsRoutes(adapter, { promotions: repos.promotion })
  registerAdminCategoriesRoutes(adapter, { category: services.category })
  registerAdminAdminsRoutes(adapter, { config, auth: services.auth, email: adapters.email })
  registerAdminSettingsRoutes(adapter, {
    config,
    slots: deps.settingsSlots,
    settings: repos.settings,
    publisher: deps.publisher,
    adapters,
  })
}
