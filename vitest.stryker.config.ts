import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

// Used only by Stryker (stryker.config.mjs): the Vitest runner cannot pick one project out of the workspace
// config, so this mirrors the platform-unit project with the importers' mapper tests and the Stripe adapter's, and the
// admin project.
export default defineConfig({
  test: {
    name: 'platform-unit',
    environment: 'node',
    // One worker, as Stryker's runner sets it: each of its runners is a process of its own, and their number is the
    // cap (`concurrency` in stryker.config.mjs).
    maxWorkers: 1,
    fsModuleCache: false,
    // A fixed fast-check seed, so a property test kills the same mutants on every run.
    setupFiles: ['vitest.stryker.setup.ts'],
    include: [
      'packages/platform/src/**/*.test.ts',
      'packages/importers/tests/mappers/**/*.test.ts',
      'packages/adapters/payments/stripe/src/**/*.test.ts',
    ],
    // The sandbox leaves out packages/platform/tests (stryker.config.mjs), so the unit tests below, which import its
    // support modules or fixtures, cannot load there, and a test file that cannot load fails Stryker's initial run.
    exclude: [
      'packages/platform/tests/**',
      'packages/platform/src/agents/acp/discounts.test.ts',
      'packages/platform/src/agents/agent-cart-source.test.ts',
      'packages/platform/src/agents/readiness.test.ts',
      'packages/platform/src/agents/ucp-surface.test.ts',
      'packages/platform/src/agents/ucp-tools.test.ts',
      'packages/platform/src/assistant/loop.bulk.test.ts',
      'packages/platform/src/assistant/loop.date.test.ts',
      'packages/platform/src/assistant/loop.mask.test.ts',
      'packages/platform/src/assistant/loop.records.test.ts',
      'packages/platform/src/assistant/loop.stops.test.ts',
      'packages/platform/src/assistant/loop.summary.test.ts',
      'packages/platform/src/assistant/loop.taint.test.ts',
      'packages/platform/src/assistant/stamp.test.ts',
      'packages/platform/src/assistant/summary.test.ts',
      'packages/platform/src/mcp/invoke.args.test.ts',
      'packages/platform/src/mcp/invoke.meta.test.ts',
      'packages/platform/src/mcp/invoke.test.ts',
      'packages/platform/src/mcp/registry.test.ts',
      'packages/platform/src/routes/password-routes.tools.test.ts',
      'packages/platform/src/routes/schemas.test.ts',
      'packages/platform/src/routes/schemas.tools.test.ts',
      'packages/platform/src/routes/verification-routes.tools.test.ts',
      'packages/platform/src/settings/crypto.test.ts',
    ],
    projects: [
      // The settings above.
      { extends: true, test: { name: 'platform-unit' } },
      {
        // An inline project inherits the root's `include` unless told not to, and would run every platform test in jsdom.
        extends: false,
        resolve: {
          alias: { '@': fileURLToPath(new URL('./apps/admin/src', import.meta.url)) },
        },
        test: {
          name: 'admin',
          environment: 'jsdom',
          fsModuleCache: false,
          setupFiles: ['vitest.stryker.setup.ts', 'apps/admin/src/tests/setup.ts'],
          // The tests beside the mutated code, and the few order and product page tests that send its writes. Not every
          // page test: each reaches lib/api.ts, and a surviving mutant there would rerun them all, over an hour for
          // that file alone.
          include: [
            'apps/admin/src/hooks/**/*.test.tsx',
            'apps/admin/src/lib/**/*.test.ts',
            'apps/admin/src/lib/**/*.test.tsx',
            'apps/admin/src/realtime/**/*.test.ts',
            'apps/admin/src/components/orders/**/*.test.tsx',
            'apps/admin/src/pages/OrderDetailPage.actions.test.tsx',
            'apps/admin/src/pages/OrderDetailPage.ship.test.tsx',
            'apps/admin/src/pages/ProductEditPage.test.tsx',
            'apps/admin/src/pages/ProductEditPage.live.test.tsx',
            'apps/admin/src/pages/ProductEditPage.weight.test.tsx',
          ],
        },
      },
    ],
  },
})
