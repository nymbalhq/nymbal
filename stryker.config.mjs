// Mutation testing of the platform services and repositories, of the WooCommerce importer's mappers, of the Stripe
// adapter, and of the admin's code that decides money, what a save sends, sign-in and live updates. Run with `pnpm mutation`.
//
// Stryker runs in a sandbox under .stryker-tmp, never in place: in-place mode writes through symlinks in the
// checkout and its restore replaces them with copies. The sandbox holds only what the platform unit tests, the
// importer's mapper tests and the admin's tests need, and is deleted after the run together with the per-worker setup
// files the Vitest runner writes into it.
import { machineBudget } from './scripts/machine-budget.ts'
import { mutatePart } from './scripts/mutate-part.ts'

// The machine's budget (scripts/machine-budget.ts), not the cores less one, unless CI sizes its own.
const concurrency = machineBudget().stryker

/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  ...(concurrency === undefined ? {} : { concurrency }),
  testRunner: 'vitest',
  // Each test file in a process, not a worker thread: Node unloads a native addon when a worker exits, and
  // better-sqlite3's finalizers then jump into the unmapped library and crash the run (seen on macOS).
  vitest: { configFile: 'vitest.stryker.config.ts', pool: 'forks' },
  plugins: ['@stryker-mutator/vitest-runner'],
  // The nightly measures the set in parts, each a job of its own (NYMBAL_MUTATE_PART, scripts/mutate-part.ts).
  mutate: mutatePart([
    'packages/platform/src/services/**/*.ts',
    'packages/platform/src/repositories/**/*.ts',
    'packages/platform/src/adapters/promotions/**/*.ts',
    'packages/platform/src/adapters/tax/**/*.ts',
    // Measured by the integration run too (stryker.integration.config.mjs); here by the unit tests beside them.
    'packages/platform/src/events/relay.ts',
    'packages/platform/src/events/publisher.ts',
    // The sunset sweep of imported password hashes, by the unit test beside it.
    'packages/platform/src/sweepers/legacy-password-sweeper.ts',
    // The content role's copy rules and claim guard, by the unit tests beside them.
    'packages/platform/src/roles/claims.ts',
    'packages/platform/src/roles/seo-rules.ts',
    // The sweep that retries filings owed to the tax provider, by the unit test beside it.
    'packages/platform/src/sweepers/tax-document-sweeper.ts',
    // Secret scrubbing for logs and error answers, by the unit test beside it.
    'packages/platform/src/settings/secret-set.ts',
    // The read models' document builders, the order timeline and the recently-viewed list, by the unit tests beside
    // them and the projections'. The reprojection (settle) and the projections' row reads (sources) are measured by the
    // integration run too.
    'packages/platform/src/read-models/**/*.ts',
    'packages/importers/src/woocommerce/mappers/**/*.ts',
    // What Stripe is asked to charge and refund, and which webhooks are believed, by the unit tests beside them.
    'packages/adapters/payments/stripe/src/stripe-adapter.ts',
    'packages/adapters/payments/stripe/src/stripe-amount.ts',
    // The admin, file by file: what a wrong line would charge, save, sign in or leave stale. Its pages, and the hooks
    // that only read or pass a form through, stay out.
    'apps/admin/src/hooks/useAuth.ts',
    'apps/admin/src/hooks/useIntentKey.ts',
    'apps/admin/src/hooks/useIntentWrites.ts',
    'apps/admin/src/hooks/useInventory.ts',
    'apps/admin/src/hooks/useOrderBulkAction.ts',
    'apps/admin/src/hooks/useOrders.ts',
    'apps/admin/src/hooks/useProducts.ts',
    'apps/admin/src/hooks/useProposalBulk.ts',
    'apps/admin/src/lib/api.ts',
    'apps/admin/src/lib/auth.ts',
    'apps/admin/src/lib/money.ts',
    'apps/admin/src/lib/order-bulk.ts',
    'apps/admin/src/lib/percent.ts',
    'apps/admin/src/lib/promotion-state.ts',
    'apps/admin/src/lib/sse.ts',
    'apps/admin/src/lib/variant-entry.ts',
    'apps/admin/src/realtime/handlers.ts',
    // No unit test reaches these: stryker.integration.config.mjs measures them, and the services' composition root is
    // wiring every integration test runs through. Here they would score 0 and only cost time.
    '!packages/platform/src/services/alert-service.ts',
    '!packages/platform/src/services/description.ts',
    '!packages/platform/src/services/import-removal-service.ts',
    '!packages/platform/src/services/index.ts',
    '!packages/platform/src/services/insight-service.ts',
    '!packages/platform/src/services/newsletter-service.ts',
    '!packages/platform/src/services/proposal-service.ts',
    '!packages/platform/src/services/recently-viewed-service.ts',
    '!packages/platform/src/repositories/alert-subscription.ts',
    '!packages/platform/src/repositories/email-suppression.ts',
    '!packages/platform/src/repositories/email-verification-token.ts',
    '!packages/platform/src/repositories/newsletter-subscription.ts',
    '!packages/platform/src/repositories/order-tax-document.ts',
    '!packages/platform/src/repositories/password-reset-token.ts',
    '!packages/platform/src/repositories/proposal.ts',
    '!packages/platform/src/repositories/report-rollup.ts',
    '!packages/platform/src/repositories/insight.ts',
    '!packages/platform/src/repositories/review.ts',
    '!packages/platform/src/repositories/notification.ts',
    '!packages/platform/src/repositories/heartbeat-run.ts',
    // The rebuilders run only at boot and in a replay, which no unit test reaches.
    '!packages/platform/src/read-models/index.ts',
    '!packages/platform/src/read-models/catalogue.ts',
    '!packages/platform/src/read-models/customers.ts',
    '!packages/platform/src/read-models/orders.ts',
    '!packages/platform/src/read-models/search.ts',
    '!packages/platform/src/read-models/model.ts',
    // Only the CLI's replay opens the read models this way, and no platform test does: every mutant here survives,
    // each against the whole suite, in either run.
    '!packages/platform/src/read-models/open.ts',
    '!**/*.test.ts',
    // Test vectors and the helpers the tests derive from them, beside the code they test.
    '!packages/platform/src/services/fixtures/**',
    '!**/*.d.ts',
    // Type tests (`expectTypeOf`): tsc checks them, nothing runs them, so every mutant would survive.
    '!**/*.test-d.ts',
  ]),
  // An allowlist: every root entry is left out except the platform, importers, types and Stripe packages, the admin and
  // the root configs they build with. The importers' tests stay in: its mapper tests read the recorded stores under them.
  // Workspace dependencies resolve through the node_modules links Stryker adds to the sandbox.
  ignorePatterns: [
    '/*',
    '!/package.json',
    '!/tsconfig*.json',
    '!/vitest.stryker.config.ts',
    '!/vitest.stryker.setup.ts',
    '!/packages',
    '/packages/*',
    '!/packages/platform',
    '/packages/platform/dist',
    '/packages/platform/tests',
    '!/packages/importers',
    '/packages/importers/dist',
    '!/packages/types',
    '/packages/types/dist',
    '!/packages/adapters',
    '/packages/adapters/*',
    '!/packages/adapters/payments',
    '/packages/adapters/payments/*',
    '!/packages/adapters/payments/stripe',
    '/packages/adapters/payments/stripe/dist',
    '!/apps',
    '/apps/*',
    '!/apps/admin',
    '/apps/admin/dist',
    '**/CLAUDE.md',
  ],
  disableTypeChecks: 'packages/platform/src/{services,repositories,adapters/promotions}/**/*.ts',
  coverageAnalysis: 'perTest',
  // A static mutant (module-level code, or a factory every test's setup calls) reruns the whole suite with a reload, last
  // in the run, against an allowance shorter than the suite's cold start: those reruns were most of the run's tail,
  // 46 of a nightly's 133 minutes. Only pure static mutants are skipped; one a test also reaches runs against it.
  ignoreStatic: true,
  reporters: ['clear-text', 'progress', 'json', 'html'],
  jsonReporter: { fileName: 'reports/mutation/mutation.json' },
  htmlReporter: { fileName: 'reports/mutation/mutation.html' },
  incremental: true,
  incrementalFile: 'reports/mutation/stryker-incremental.json',
  tempDirName: '.stryker-tmp',
  cleanTempDir: true,
}
