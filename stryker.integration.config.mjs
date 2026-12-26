// Mutation testing of the kernel files whose behaviour only the platform integration tests reach, under those tests
// (SQLite). Run with `pnpm mutation:integration`; its scores are held by mutation-ratchet.integration.json, apart from
// the unit ratchet, since the unit run scores these files lower and would fail against an integration entry.
//
// The sandbox keeps every package: the integration tests import the Fastify adapter from packages/http/src. It keeps
// the repository's shared test servers too (tests/support): without them order-email-retry fails to load there and
// kills nothing. Every run is a full measurement, so there is no incremental file.
import { machineBudget } from './scripts/machine-budget.ts'

// The machine's budget (scripts/machine-budget.ts), not the cores less one, unless CI sizes its own.
const concurrency = machineBudget().stryker

/**
 * The nightly measures this set in two jobs, each well under GitHub's six-hour cap: NYMBAL_MUTATE_PART=1 takes the
 * files before mcp/invoke.ts, 2 that file and the rest, about half the mutants each, so every file is measured once.
 * Unset, the whole set.
 * @param {string[]} files
 */
function part(files) {
  const value = process.env.NYMBAL_MUTATE_PART
  const at = files.indexOf('packages/platform/src/mcp/invoke.ts')
  if (value === undefined || value === '') return files
  if (at === -1 || (value !== '1' && value !== '2')) {
    throw new Error(`NYMBAL_MUTATE_PART is 1 or 2 and splits at mcp/invoke.ts; got ${value}`)
  }
  return value === '1' ? files.slice(0, at) : files.slice(at)
}

/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  ...(concurrency === undefined ? {} : { concurrency }),
  testRunner: 'vitest',
  // Each test file in a process, not a worker thread: Node unloads a native addon when a worker exits, and
  // better-sqlite3's finalizers then jump into the unmapped library and crash the run (seen on macOS).
  vitest: { configFile: 'vitest.stryker.integration.config.ts', pool: 'forks' },
  plugins: ['@stryker-mutator/vitest-runner'],
  mutate: part([
    'packages/platform/src/services/alert-service.ts',
    'packages/platform/src/repositories/alert-subscription.ts',
    'packages/platform/src/services/newsletter-service.ts',
    'packages/platform/src/repositories/newsletter-subscription.ts',
    'packages/platform/src/services/recently-viewed-service.ts',
    'packages/platform/src/repositories/order-access-key.ts',
    'packages/platform/src/events/relay.ts',
    'packages/platform/src/events/publisher.ts',
    'packages/platform/src/repositories/processed-event.ts',
    'packages/platform/src/repositories/email-suppression.ts',
    'packages/platform/src/repositories/order-sequence.ts',
    'packages/platform/src/services/review-service.ts',
    'packages/platform/src/repositories/review.ts',
    'packages/platform/src/services/proposal-service.ts',
    'packages/platform/src/repositories/proposal.ts',
    'packages/platform/src/services/import-removal-service.ts',
    'packages/platform/src/services/description.ts',
    'packages/platform/src/repositories/audit-entry.ts',
    'packages/platform/src/repositories/report-rollup.ts',
    'packages/platform/src/repositories/insight.ts',
    'packages/platform/src/services/insight-service.ts',
    'packages/platform/src/repositories/password-reset-token.ts',
    'packages/platform/src/assistant/loop.ts',
    'packages/platform/src/assistant/mask.ts',
    'packages/platform/src/mcp/invoke.ts',
    'packages/platform/src/mcp/withhold.ts',
    'packages/platform/src/roles/content.ts',
    'packages/platform/src/roles/category-content.ts',
    'packages/platform/src/repositories/order-tax-document.ts',
    'packages/platform/src/repositories/notification.ts',
    'packages/platform/src/repositories/heartbeat-run.ts',
    // The read models' rebuild and the reprojection every projection settles through. The builders stay with the unit
    // run: here each surviving mutant reruns some fifty integration tests, about half an hour a run for twelve points.
    'packages/platform/src/read-models/index.ts',
    'packages/platform/src/read-models/catalogue.ts',
    'packages/platform/src/read-models/customers.ts',
    'packages/platform/src/read-models/orders.ts',
    'packages/platform/src/read-models/search.ts',
    'packages/platform/src/read-models/model.ts',
    'packages/platform/src/read-models/settle.ts',
    'packages/platform/src/read-models/sources.ts',
    // What a provider's delivery may change, and the agent checkout's sessions and keys. Its routes
    // (agents/acp/surface.ts) stay out: 1,165 mutants, about an hour and a half at two runners on a Mac.
    'packages/platform/src/routes/webhooks-inbound.ts',
    'packages/platform/src/agents/acp/session.ts',
    'packages/platform/src/agents/acp/keys.ts',
  ]),
  ignorePatterns: [
    '/*',
    '!/package.json',
    '!/tsconfig*.json',
    '!/vitest.stryker.integration.config.ts',
    '!/vitest.stryker.setup.ts',
    '!/packages',
    '!/tests',
    '/tests/*',
    '!/tests/support',
    // The published schemas the agent checkout's tests hold its answers to.
    '!/tests/fixtures',
    '/tests/fixtures/*',
    '!/tests/fixtures/acp',
    '/packages/*/dist',
    // The webhook tests sign their payments with it.
    '!/packages/proof-kit/dist',
    '/packages/adapters/*/*/dist',
    '**/CLAUDE.md',
  ],
  disableTypeChecks: 'packages/platform/src/{services,repositories,assistant,mcp}/**/*.ts',
  coverageAnalysis: 'perTest',
  // The first, unmutated run of these tests can pass the default five minutes on a loaded machine.
  dryRunTimeoutMinutes: 15,
  // Static mutants are left out as in stryker.config.mjs: each reruns the whole suite with a reload, which is most of
  // the run's tail. Only pure static mutants are skipped; one a test also reaches runs against it.
  ignoreStatic: true,
  reporters: ['clear-text', 'progress', 'json', 'html'],
  jsonReporter: { fileName: 'reports/mutation-integration/mutation.json' },
  htmlReporter: { fileName: 'reports/mutation-integration/mutation.html' },
  incremental: false,
  tempDirName: '.stryker-tmp',
  cleanTempDir: true,
}
