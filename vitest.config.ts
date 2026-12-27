import { fileURLToPath } from 'node:url'
import { configDefaults, defineConfig } from 'vitest/config'
import { machineBudget } from './scripts/machine-budget.ts'

// Each spawns nested vitest runs (a certify run per case, the breakers' own suite run) and takes 10 to 15 s of CPU, so
// they run in integration-stores (its own CI job, and gate:full) rather than beside the CLI-spawning tests of `pnpm test`.
const NESTED_VITEST_RUNS = [
  'packages/cli/src/commands/test-contracts-package.test.ts',
  'tests/contracts/contract-breakers.test.ts',
]

// Each runs the real Vitest over copies of the work tree, or the registry run in Docker (Linux only): the plain gate
// never runs them (scripts/gate.ts), gate:full and dev CI do.
//
// Slow, not flaky: a case too costly for every push runs only under NYMBAL_SLOW_CASES=1, in its home project, behind
// `it.runIf(process.env['NYMBAL_SLOW_CASES'])`. The nightly's harness-tests job sets it, so a red there fails the run
// (contract-runners, harness-input-selection, harness-inputs, new-adapter-scaffold,
// mutation-integration-selection and stryker-sandbox-loads hold such cases).
const SLOW_TOOLING = [
  'tests/tooling/harness-input-selection.test.ts',
  'tests/tooling/registry-run.test.ts',
  'tests/tooling/new-adapter-scaffold.test.ts',
]

// Timing-bound: each asserts wall-clock bounds, so each is a project of its own that the gate runs as a step apart
// from every other suite in the run.
const PERF = 'packages/platform/tests/integration/search-performance.test.ts'
const PERF_POSTGRES = 'packages/platform/tests/postgres/search-performance.postgres.test.ts'

// Needs a scaffolded project and its running storefront (NYMBAL_SCAFFOLD_DIR, NYMBAL_STORE_URL; throws at collection
// without them), so it exists only when `scripts/scaffold-clean.sh <astro|nextjs>` has set them. Every other run
// (`pnpm test`, coverage, `nymbal test`, tests-fail-on-base) then cannot select it.
const scaffoldClean = process.env['NYMBAL_SCAFFOLD_DIR']
  ? [
      {
        test: {
          name: 'scaffold-clean',
          environment: 'node' as const,
          include: ['tests/scaffold/**/*.test.ts'],
        },
      },
    ]
  : []

// The same for the store's container image: it exists only when `scripts/scaffold-image.sh <astro|nextjs>` has built
// the image and started its container (NYMBAL_IMAGE and the rest; the file throws at collection without them).
const scaffoldImage = process.env['NYMBAL_IMAGE']
  ? [
      {
        test: {
          name: 'scaffold-image',
          environment: 'node' as const,
          include: ['tests/scaffold-image/**/*.test.ts'],
        },
      },
    ]
  : []

// The quickstart page's store in its container: the project exists only when `scripts/quickstart.sh <astro|nextjs>`
// has started it (NYMBAL_CONTAINER and the rest; the file throws at collection without them).
const quickstart = process.env['NYMBAL_CONTAINER']
  ? [
      {
        test: {
          name: 'quickstart',
          environment: 'node' as const,
          include: ['tests/quickstart/**/*.test.ts'],
        },
      },
    ]
  : []

// The live Stripe test-mode proof of agentic checkout (real PaymentIntents, on the test keys scripts/stripe-live.sh
// finds): the project exists only when that script has set NYMBAL_STRIPE_LIVE=1, never because a Stripe key is in the
// environment, so `pnpm test`, coverage and tests-fail-on-base cannot select it.
const stripeLive =
  process.env['NYMBAL_STRIPE_LIVE'] === '1'
    ? [
        {
          test: {
            name: 'stripe-live',
            environment: 'node' as const,
            include: ['packages/platform/tests/live/**/*.test.ts'],
            testTimeout: 120000,
            hookTimeout: 120000,
          },
        },
      ]
    : []

// The origin lock on a real Cloudflare zone and a deployed app: the project exists only when
// `scripts/cloudflare-live.sh` sets NYMBAL_CLOUDFLARE_LIVE=1 (the file throws at collection without its inputs), so no
// CI job, `pnpm test` or gate run can select it. Its calls cross the internet, and a Fly secret change restarts the app.
const cloudflareLive =
  process.env['NYMBAL_CLOUDFLARE_LIVE'] === '1'
    ? [
        {
          test: {
            name: 'cloudflare-live',
            environment: 'node' as const,
            include: ['packages/adapters/security/cloudflare/tests/live/**/*.test.ts'],
            testTimeout: 300_000,
            hookTimeout: 300_000,
          },
        },
      ]
    : []

// Quarantined: each went red then green with no code change in a gate or CI. It runs in the `nightly` project
// (NYMBAL_NIGHTLY=1; .github/workflows/nightly.yml) until it is fixed, and its home project leaves it out: through
// that project's own `exclude` when it has one (cli), else behind `describe.runIf(process.env.NYMBAL_NIGHTLY)` in the
// file (integration-stores), because a project-level `exclude` replaces the `--exclude` list the sentinels control run
// passes and would let the whole project in. A single quarantined case stays in its file the same way, with its file
// in the nightly project's include.
const NIGHTLY: string[] = []
const nightly = process.env['NYMBAL_NIGHTLY']
  ? [
      {
        test: {
          name: 'nightly',
          environment: 'node' as const,
          include: NIGHTLY,
          testTimeout: 90000,
          hookTimeout: 90000,
        },
      },
    ]
  : []

// The machine's budget (scripts/machine-budget.ts): a few workers, not one per core, unless CI sizes its own. The gate
// hands each step the same fixed cap (scripts/gate.ts).
const maxWorkers = machineBudget().vitest

// Set by the sentinel runs (scripts/sentinels.ts), which run nearly the whole suite at once under load, and by the
// gate for every Vitest step it runs off CI (scripts/gate.ts), since capped workers may share the cores: each
// project's own timeouts, or Vitest's defaults where it sets none, are multiplied. A CLI --testTimeout would replace
// the longer budgets some projects set instead.
const timeoutScale = Number(process.env['NYMBAL_TEST_TIMEOUT_SCALE'] ?? 1)
if (!Number.isInteger(timeoutScale) || timeoutScale < 1) {
  throw new Error(
    `NYMBAL_TEST_TIMEOUT_SCALE must be a positive integer; got "${process.env['NYMBAL_TEST_TIMEOUT_SCALE']}"`,
  )
}
function scaled<P extends { test: { testTimeout?: number; hookTimeout?: number } }>(
  projects: P[],
): P[] {
  if (timeoutScale === 1) return projects
  return projects.map((p) => ({
    ...p,
    test: {
      ...p.test,
      testTimeout: (p.test.testTimeout ?? 5000) * timeoutScale,
      hookTimeout: (p.test.hookTimeout ?? 10000) * timeoutScale,
    },
  }))
}

// Set by the gate to leave projects out (scripts/gate.ts). Vitest ORs repeated `--project` filters, so a negation added
// to `pnpm test`'s `!integration-*` would select every project that one keeps; this list applies before any filter.
const skipProjects = (process.env['NYMBAL_VITEST_SKIP_PROJECTS'] ?? '')
  .split(',')
  .filter((name) => name !== '')

// Set by the gate for a sharded run of a change with no harness path in it (scripts/gate.ts): the tooling tests that
// read a changed file, comma-separated, and the only ones the run takes.
const toolingFiles = process.env['NYMBAL_VITEST_TOOLING_FILES']?.split(',')
const toolingOnly =
  toolingFiles === undefined
    ? undefined
    : toolingFiles.filter((file) => !SLOW_TOOLING.includes(file))

type Named = { test: { name: string } }
function kept(project: Named, index: number, all: Named[]): boolean {
  const unknown = skipProjects.filter((name) => !all.some((p) => p.test.name === name))
  if (index === 0 && unknown.length > 0) {
    throw new Error(`NYMBAL_VITEST_SKIP_PROJECTS names no project: ${unknown.join(', ')}`)
  }
  if (project.test.name === 'tooling' && toolingOnly?.length === 0) return false
  return !skipProjects.includes(project.test.name)
}

export default defineConfig({
  test: {
    // Every run is one-off; watching many worktrees fills the disk. `pnpm test:watch` asks for it explicitly.
    watch: false,
    // Vitest 5's cache of transformed modules: over 200 MB in each worktree after one run, for the 1% of a run that
    // transforming takes. Off in every Vitest config here.
    fsModuleCache: false,
    // The nightly's run of an empty quarantine list passes; once it names a file, a path that matches nothing fails.
    ...(nightly.length > 0 && NIGHTLY.length === 0 ? { passWithNoTests: true } : {}),
    ...(maxWorkers === undefined ? {} : { maxWorkers }),
    // The scaffold's files one at a time (a root option, not a project one): the preview's file walks the project and
    // runs its own store beside dev, while others rewrite the config (clean-machine) or add a product (mcp-agent).
    ...(process.env['NYMBAL_SCAFFOLD_DIR'] ? { fileParallelism: false } : {}),
    // Node 25+ defines a global `localStorage` that is undefined without --localstorage-file, and it shadows the one
    // jsdom and happy-dom install; without Node's, the test environment's is the only one.
    execArgv: ['--no-experimental-webstorage'],
    projects: scaled([
      {
        test: {
          name: 'create-app',
          environment: 'node',
          include: ['packages/create-app/test/**/*.test.ts'],
        },
      },
      {
        test: {
          name: 'cli',
          environment: 'node',
          include: ['packages/cli/src/**/*.test.ts'],
          exclude: [...configDefaults.exclude, ...NESTED_VITEST_RUNS, ...NIGHTLY],
          // `nymbal add`'s cases spawn the CLI on a scaffolded store.
          testTimeout: 30000,
        },
      },
      {
        test: {
          name: 'http',
          environment: 'node',
          include: ['packages/http/src/**/*.test.ts'],
          testTimeout: 10000,
        },
      },
      {
        test: {
          name: 'platform-unit',
          environment: 'node',
          include: ['packages/platform/src/**/*.test.ts'],
          exclude: ['packages/platform/tests/**'],
        },
      },
      {
        test: {
          name: 'platform-integration',
          environment: 'node',
          // Files share a worker's process and its loaded kernel: loading it anew for each file was over half of this
          // project's CPU time. A file that sets the environment, a clock or a global puts it back.
          isolate: false,
          include: ['packages/platform/tests/integration/**/*.test.ts'],
          exclude: [...configDefaults.exclude, PERF],
          // Every transaction a test commits is checked for its event (tests/support/write-audit.ts).
          setupFiles: ['packages/platform/tests/integration/write-audit.setup.ts'],
          testTimeout: 30000,
        },
      },
      {
        test: {
          name: 'perf',
          environment: 'node',
          include: [PERF],
          testTimeout: 30000,
        },
      },
      {
        test: {
          name: 'adapters',
          environment: 'node',
          include: ['packages/adapters/*/*/src/**/*.test.ts'],
          // Their contract suites need the compose services: integration-stores runs them.
          exclude: [...configDefaults.exclude, 'packages/adapters/{document-store,event-bus}/**'],
        },
      },
      {
        test: {
          name: 'sdk',
          environment: 'node',
          include: ['packages/sdk/src/**/*.test.ts', 'packages/sdk/tests/**/*.test.ts'],
        },
      },
      {
        test: {
          name: 'web-components',
          environment: 'happy-dom',
          include: ['packages/web-components/src/**/*.test.ts'],
          setupFiles: ['packages/web-components/tests/setup.ts'],
          // Its property tests take up to 4.7 s on a CI runner, and runners differ by half: the default 5 s went red.
          testTimeout: 15_000,
          pool: 'forks',
          isolate: true,
        },
      },
      {
        test: {
          name: 'react',
          environment: 'jsdom',
          include: ['packages/react/src/**/*.test.tsx', 'packages/react/src/**/*.test.ts'],
          setupFiles: ['packages/react/tests/setup.ts'],
        },
      },
      {
        test: {
          name: 'contracts-native',
          environment: 'node',
          isolate: false,
          include: ['tests/contracts/**/*.test.ts'],
          exclude: [...configDefaults.exclude, ...NESTED_VITEST_RUNS],
        },
      },
      {
        // The Next template's own `@/…` imports (its tsconfig paths).
        resolve: {
          alias: { '@': fileURLToPath(new URL('./templates/nextjs', import.meta.url)) },
        },
        test: {
          name: 'templates',
          environment: 'node',
          include: ['templates/*/tests/**/*.test.ts', 'templates/*/tests/**/*.test.tsx'],
        },
      },
      {
        test: {
          name: 'factories',
          environment: 'node',
          include: ['packages/test-factories/src/**/*.test.ts'],
        },
      },
      {
        test: {
          name: 'config',
          environment: 'node',
          include: ['packages/config/src/**/*.test.ts'],
        },
      },
      {
        test: {
          name: 'types',
          environment: 'node',
          include: ['packages/types/src/**/*.test.ts'],
        },
      },
      {
        test: {
          // Needs a Postgres server (NYMBAL_TEST_POSTGRES_URL; `docker compose up -d --wait` starts one). It is
          // left out of the default run: `pnpm test` excludes it and `pnpm gate:full` runs it.
          name: 'integration-postgres',
          environment: 'node',
          include: ['packages/platform/tests/postgres/**/*.test.ts'],
          exclude: [...configDefaults.exclude, PERF_POSTGRES],
          testTimeout: 30000,
          // Dropping a file's test databases in afterAll waits on the shared server, past 10 s under load.
          hookTimeout: 30000,
        },
      },
      {
        test: {
          // Named under integration-* so the `!integration-*` runs leave it out with integration-postgres.
          name: 'integration-postgres-perf',
          environment: 'node',
          include: [PERF_POSTGRES],
          testTimeout: 30000,
        },
      },
      {
        test: {
          // Needs Redis, Postgres and MinIO (NYMBAL_TEST_REDIS_URL, NYMBAL_TEST_POSTGRES_URL, NYMBAL_TEST_S3_ENDPOINT;
          // `docker compose up -d --wait` starts all three): the Redis and Postgres JSONB document stores, the Redis
          // Streams bus and the S3 media storage against their contracts, the kernel on them (it loads the built
          // packages), the S3 imports, and the E2E harness's per-run stores. `nymbal add redis` is proved on a scaffold
          // made in the checkout as smoke-astro and installed with pnpm, so it needs the build, and no smoke-astro left
          // there. Also the nested vitest runs above, which need only the build. Left out of the default run like
          // integration-postgres (`pnpm test` leaves out integration-*), and gate:full and the PR's integration job
          // run it.
          name: 'integration-stores',
          environment: 'node',
          include: [
            'packages/adapters/{document-store,event-bus}/*/src/**/*.test.ts',
            'packages/platform/tests/primitives/**/*.test.ts',
            'tests/stores/**/*.test.ts',
            ...NESTED_VITEST_RUNS,
          ],
          testTimeout: 60000,
          hookTimeout: 60000,
        },
      },
      {
        test: {
          name: 'proof-kit',
          environment: 'node',
          include: ['packages/proof-kit/tests/*.test.ts'],
          testTimeout: 30000,
        },
      },
      {
        test: {
          // Needs Postgres and Mailpit (NYMBAL_TEST_POSTGRES_URL, NYMBAL_TEST_MAILPIT_URL; `docker compose up -d --wait`
          // starts both). Left out of the default run like integration-postgres: `pnpm test` excludes it and
          // `pnpm gate:full` runs it.
          name: 'proof-kit-services',
          environment: 'node',
          include: ['packages/proof-kit/tests/services/**/*.test.ts'],
          testTimeout: 30000,
        },
      },
      {
        test: {
          name: 'importers-unit',
          environment: 'node',
          include: [
            'packages/importers/tests/mappers/**/*.test.ts',
            'packages/importers/tests/client.test.ts',
            'packages/importers/tests/enrichment.test.ts',
            'packages/importers/tests/report.test.ts',
            'packages/importers/tests/preview/**/*.test.ts',
          ],
        },
      },
      {
        test: {
          name: 'importers-integration',
          environment: 'node',
          include: ['packages/importers/tests/integration/**/*.test.ts'],
          testTimeout: 60000,
        },
      },
      {
        resolve: {
          alias: { '@': fileURLToPath(new URL('./apps/admin/src', import.meta.url)) },
        },
        test: {
          name: 'admin',
          environment: 'jsdom',
          include: ['apps/admin/src/**/*.test.{ts,tsx}'],
          setupFiles: ['apps/admin/src/tests/setup.ts'],
        },
      },
      ...scaffoldClean,
      ...scaffoldImage,
      ...quickstart,
      ...stripeLive,
      ...cloudflareLive,
      ...nightly,
      {
        test: {
          name: 'architecture',
          environment: 'node',
          include: ['tests/architecture/**/*.test.ts'],
        },
      },
      {
        // These tests import modules they write under the OS temp directory, outside the workspace root that Vite
        // serves from by default.
        server: { fs: { strict: false } },
        test: {
          name: 'tooling',
          environment: 'node',
          include: toolingOnly ?? ['tests/tooling/**/*.test.ts'],
          exclude: [...configDefaults.exclude, ...SLOW_TOOLING],
          testTimeout: 60000,
        },
      },
      {
        server: { fs: { strict: false } },
        test: {
          name: 'tooling-slow',
          environment: 'node',
          include: SLOW_TOOLING,
          testTimeout: 60000,
        },
      },
    ]).filter(kept),
    coverage: {
      provider: 'v8',
      include: ['packages/*/src/**', 'packages/adapters/*/*/src/**'],
      exclude: [
        '**/generated/**',
        '**/*.generated.ts',
        '**/*.d.ts',
        '**/*.test.ts',
        '**/*.test.tsx',
        '**/dist/**',
        'packages/*/src/index.ts',
        'packages/adapters/*/*/src/index.ts',
        '**/tests/**',
        'packages/test-factories/**',
        'packages/contract-tests/**',
        'packages/proof-kit/**',
      ],
    },
  },
})
