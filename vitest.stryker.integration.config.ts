import { defineConfig } from 'vitest/config'

// Used only by Stryker (stryker.integration.config.mjs): the platform-integration project narrowed to the test families
// that reach the files that config mutates. Prefix globs take in a new test of a family with no change here; the
// tests that spawn processes or import from outside the sandbox stay out (adapter-graph, capabilities-route, and
// audit-actors, audit-entries, report-rollups and tax-documents, which reach the proof kit's dist): Stryker's initial
// run fails on a test file that cannot load. The unit tests beside the relay and the publisher are in too: they reach
// what no store-level test can (the outage probe's bounds, start and stop, the bus wrapper, a correlated publisher); so
// is the proposal service's, for a settle that loses.
export default defineConfig({
  test: {
    name: 'platform-integration',
    environment: 'node',
    // One worker, as Stryker's runner sets it: each of its runners is a process of its own, and their number is the
    // cap (`concurrency` in stryker.integration.config.mjs).
    maxWorkers: 1,
    // The files a mutant's tests are in share that worker's process and its loaded kernel, not a new one each.
    isolate: false,
    fsModuleCache: false,
    // A fixed fast-check seed, so a property test kills the same mutants on every run.
    setupFiles: ['vitest.stryker.setup.ts'],
    include: [
      'packages/platform/tests/integration/alerts*.test.ts',
      'packages/platform/tests/integration/newsletter*.test.ts',
      'packages/platform/tests/integration/recently-viewed-*.test.ts',
      'packages/platform/tests/integration/order-access*.test.ts',
      'packages/platform/tests/integration/order-key-*.test.ts',
      'packages/platform/tests/integration/order-sequence*.test.ts',
      'packages/platform/tests/integration/admin-variant-price.test.ts',
      'packages/platform/tests/integration/outbox*.test.ts',
      'packages/platform/tests/integration/event-retries*.test.ts',
      'packages/platform/tests/integration/order-email-retry*.test.ts',
      'packages/platform/tests/integration/email-feedback*.test.ts',
      'packages/platform/tests/integration/email-outage.test.ts',
      'packages/platform/tests/integration/event-retention*.test.ts',
      'packages/platform/tests/integration/review*.test.ts',
      'packages/platform/tests/integration/product-ratings*.test.ts',
      'packages/platform/tests/integration/import-copy*.test.ts',
      'packages/platform/tests/integration/proposals*.test.ts',
      'packages/platform/tests/integration/stuck-proposals*.test.ts',
      'packages/platform/tests/integration/import-removal-*.test.ts',
      'packages/platform/tests/integration/product-description*.test.ts',
      'packages/platform/tests/integration/audit-headers.test.ts',
      'packages/platform/tests/integration/audit-idempotency.test.ts',
      'packages/platform/tests/integration/order-tax-documents.test.ts',
      'packages/platform/tests/integration/report-rollups-*.test.ts',
      'packages/platform/tests/integration/admin-reports*.test.ts',
      'packages/platform/tests/integration/report-rebuild*.test.ts',
      'packages/platform/tests/integration/night-shift-*.test.ts',
      'packages/platform/tests/integration/admin-insights*.test.ts',
      'packages/platform/tests/integration/insight-guidance*.test.ts',
      'packages/platform/tests/integration/password-*.test.ts',
      'packages/platform/tests/integration/login-account-ceiling.test.ts',
      'packages/platform/src/events/*.test.ts',
      'packages/platform/src/services/proposal-service.test.ts',
      // The content role: its runs reach the proposal service's withhold and the repository's proposer and tool filters.
      'packages/platform/tests/integration/content-role*.test.ts',
      'packages/platform/src/roles/content.test.ts',
      'packages/platform/src/roles/category-content.test.ts',
      // The assistant's boundary: what its loop and the tool surface refuse, mask and keep for a person. The golden set's
      // own runs are left out (27 questions per test, a full run per mutant it reaches).
      'packages/platform/tests/integration/assistant-safety.test.ts',
      'packages/platform/tests/integration/assistant-guards.test.ts',
      'packages/platform/tests/integration/assistant-bulk.test.ts',
      'packages/platform/tests/integration/assistant-masking.test.ts',
      'packages/platform/src/assistant/loop*.test.ts',
      'packages/platform/src/assistant/mask*.test.ts',
      'packages/platform/src/mcp/invoke*.test.ts',
      'packages/platform/src/mcp/withhold.test.ts',
      'packages/platform/src/repositories/email-suppression.test.ts',
      // The read models: their rebuild, catch-up and swap, the reprojection that settles, and the documents they build.
      // storefront-listed and order-timeline stay out: they reach the E2E fixtures and the proof kit's dist.
      'packages/platform/tests/integration/read-model-settle.test.ts',
      'packages/platform/tests/integration/rebuild-swap.test.ts',
      'packages/platform/tests/integration/replay-*.test.ts',
      'packages/platform/tests/integration/categories-all.test.ts',
      'packages/platform/tests/integration/warm-up-derived.test.ts',
      'packages/platform/src/read-models/*.test.ts',
      // The notifier's record and claims, the heartbeat's runs the morning brief reads, and the report its screen reads.
      'packages/platform/tests/integration/notifier-*.test.ts',
      'packages/platform/tests/integration/notification*.test.ts',
      'packages/platform/tests/integration/operator-health-*.test.ts',
      'packages/platform/tests/integration/heartbeat-records*.test.ts',
      'packages/platform/tests/integration/heartbeat-report*.test.ts',
      // Incoming webhooks, and the agent checkout.
      'packages/platform/tests/integration/inbound-webhooks.test.ts',
      'packages/platform/tests/integration/stripe-webhook-contract.test.ts',
      'packages/platform/tests/integration/webhook-*.test.ts',
      'packages/platform/tests/integration/provider-refund-outcomes.test.ts',
      'packages/platform/tests/integration/shipping-tracking*.test.ts',
      'packages/platform/tests/integration/acp-*.test.ts',
      'packages/platform/src/agents/acp/*.test.ts',
    ],
    testTimeout: 30000,
  },
})
