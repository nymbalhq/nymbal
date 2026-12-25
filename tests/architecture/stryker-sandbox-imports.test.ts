// Reads: stryker.config.mjs, vitest.stryker.config.ts, packages/platform/src/**/*.test.ts, packages/importers/tests/mappers/**/*.test.ts, apps/admin/src/**/*.test.ts, apps/admin/src/**/*.test.tsx, packages/adapters/payments/stripe/src/**/*.test.ts
// Reads: stryker.integration.config.mjs, vitest.stryker.integration.config.ts, packages/platform/tests/integration/**/*.test.ts
import { globSync, readFileSync } from 'node:fs'
import { join, matchesGlob, posix, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import strykerVitest from '../../vitest.stryker.config'
import strykerIntegrationVitest from '../../vitest.stryker.integration.config'
import { REPO_ROOT } from './workspace-manifests'

// Stryker copies only part of the checkout into its sandbox (stryker.config.mjs `ignorePatterns`). A unit test that
// imports a file left out of the sandbox fails to load there, and that fails Stryker's initial run, while the same test
// passes in `pnpm test`. Such a test joins `exclude` in vitest.stryker.config.ts, unless it tests the code Stryker
// mutates: excluding that one, or moving it alone, would leave its mutants unmeasured. The integration run
// (stryker.integration.config.mjs) is held to the same rule.

type Config = { mutate: string[]; ignorePatterns: string[] }

/** Whether the sandbox leaves a path out: the last pattern that matches it, or a directory above it, ignores it. */
function leftOutOfSandbox(path: string, { ignorePatterns }: Config): boolean {
  const parts = path.split('/')
  return parts.some((_, i) => {
    const prefix = parts.slice(0, i + 1).join('/')
    const last = ignorePatterns.findLast((p) => matchesGlob(prefix, p.replace(/^!?\/?/, '')))
    return last !== undefined && !last.startsWith('!')
  })
}

/** The importers' mapper tests sit apart from the mappers Stryker mutates, and not every one is named for its source. */
const MAPPER_TESTS = 'packages/importers/tests/mappers/'

/** Whether a test file tests the mutate set: its path, or the source it is named for, matches a mutate glob. */
function testsMutatedCode(file: string, config: Config): boolean {
  if (file.startsWith(MAPPER_TESTS)) return true
  const globs = config.mutate.filter((g) => !g.startsWith('!'))
  const source = file.replace(/\.test\.tsx?$/, '.ts')
  return globs.some((g) => matchesGlob(file, g) || matchesGlob(source, g))
}

/** The relative imports of a test file (static, dynamic and re-exports) that resolve to a path left out. */
function importsOutOfSandbox(file: string, source: string, config: Config): string[] {
  return ts
    .preProcessFile(source, true, true)
    .importedFiles.map((ref) => ref.fileName)
    .filter((spec) => spec.startsWith('.'))
    .filter((spec) =>
      leftOutOfSandbox(posix.normalize(posix.join(posix.dirname(file), spec)), config),
    )
}

/** A Stryker config, loaded by URL: it is plain JavaScript with no declaration file. */
const loadConfig = async (file = 'stryker.config.mjs'): Promise<Config> =>
  ((await import(pathToFileURL(join(REPO_ROOT, file)).href)) as { default: Config }).default

const KEEP_MEASURED =
  'import a helper the sandbox keeps (packages/platform/src/tests, packages/importers/tests, apps/admin/src/tests), or move the test to packages/platform/tests/integration and its source to stryker.integration.config.mjs'

type VitestConfig = typeof strykerVitest

/** What a Stryker run's Vitest config includes and excludes: the root's settings and each inline project's. */
function selection(vitest: VitestConfig): { included: string[]; excluded: string[] } {
  const projects = [
    vitest.test ?? {},
    ...(vitest.test?.projects ?? []).flatMap((p) =>
      typeof p === 'object' && 'test' in p && p.test ? [p.test] : [],
    ),
  ]
  return {
    included: [...new Set(projects.flatMap((p) => p.include ?? []))],
    excluded: [...new Set(projects.flatMap((p) => p.exclude ?? []))],
  }
}

type Sandbox = { stryker: string; vitestFile: string; vitest: VitestConfig; keepMeasured: string }

const UNIT: Sandbox = {
  stryker: 'stryker.config.mjs',
  vitestFile: 'vitest.stryker.config.ts',
  vitest: strykerVitest,
  keepMeasured: KEEP_MEASURED,
}
const INTEGRATION: Sandbox = {
  stryker: 'stryker.integration.config.mjs',
  vitestFile: 'vitest.stryker.integration.config.ts',
  vitest: strykerIntegrationVitest,
  keepMeasured:
    'keep what it imports in the sandbox (ignorePatterns in stryker.integration.config.mjs)',
}

/** Each import that cannot load in the sandbox, with its fix. A test of mutated code is refused even when excluded. */
function offenders(
  config: Config,
  files: string[],
  exclude: string[],
  read: (file: string) => string,
  sandbox: Sandbox = UNIT,
): string[] {
  return files.flatMap((file) => {
    const mutated = testsMutatedCode(file, config)
    if (!mutated && exclude.some((glob) => matchesGlob(file, glob))) return []
    const fix = mutated ? sandbox.keepMeasured : `add '${file}' to exclude in ${sandbox.vitestFile}`
    return importsOutOfSandbox(file, read(file), config).map(
      (spec) => `${file} imports ${spec}, which the Stryker sandbox leaves out: ${fix}`,
    )
  })
}

describe('the unit tests Stryker runs load in its sandbox', () => {
  it('a test that imports a file left out is refused until it is excluded, and a test of mutated code even then', async () => {
    const config = await loadConfig()
    const kernel = "import { createKernel } from '../../tests/support/kernel.js'"
    const sources: Record<string, string> = {
      'packages/platform/src/services/planted.test.ts': [
        kernel,
        "import { createCartService } from './cart-service.js'",
        "const later = () => import('../../tests/support/money.js')",
      ].join('\n'),
      'packages/platform/src/events/relay.test.ts':
        "export { x } from '../../tests/support/outbox.js'",
      'packages/platform/src/routes/planted.test.ts': kernel,
      'packages/platform/src/routes/excluded.test.ts': kernel,
      'packages/platform/src/agents/planted.test.ts':
        "import { validate } from '../../../../tests/fixtures/ucp/validate.js'",
      'packages/platform/src/repositories/planted.test.ts': "import { db } from '../db/index.js'",
      'packages/importers/tests/mappers/planted.test.ts': [
        "import { store } from '../fixtures/store.js'",
        "import { order } from '../../../../tests/fixtures/order.js'",
      ].join('\n'),
      'apps/admin/src/hooks/useOrders.test.tsx':
        "import { orders } from '../../../../tests/fixtures/orders.js'",
    }
    const exclude = [
      'packages/platform/src/services/planted.test.ts',
      'packages/platform/src/routes/excluded.test.ts',
    ]
    const leftOut = 'which the Stryker sandbox leaves out'
    expect(offenders(config, Object.keys(sources), exclude, (file) => sources[file] ?? '')).toEqual(
      [
        `packages/platform/src/services/planted.test.ts imports ../../tests/support/kernel.js, ${leftOut}: ${KEEP_MEASURED}`,
        `packages/platform/src/services/planted.test.ts imports ../../tests/support/money.js, ${leftOut}: ${KEEP_MEASURED}`,
        `packages/platform/src/events/relay.test.ts imports ../../tests/support/outbox.js, ${leftOut}: ${KEEP_MEASURED}`,
        `packages/platform/src/routes/planted.test.ts imports ../../tests/support/kernel.js, ${leftOut}: add 'packages/platform/src/routes/planted.test.ts' to exclude in vitest.stryker.config.ts`,
        `packages/platform/src/agents/planted.test.ts imports ../../../../tests/fixtures/ucp/validate.js, ${leftOut}: add 'packages/platform/src/agents/planted.test.ts' to exclude in vitest.stryker.config.ts`,
        `packages/importers/tests/mappers/planted.test.ts imports ../../../../tests/fixtures/order.js, ${leftOut}: ${KEEP_MEASURED}`,
        `apps/admin/src/hooks/useOrders.test.tsx imports ../../../../tests/fixtures/orders.js, ${leftOut}: ${KEEP_MEASURED}`,
      ],
    )
  })

  it.each([
    { name: 'unit', sandbox: UNIT, projects: ['packages/', 'apps/admin/'] },
    { name: 'integration', sandbox: INTEGRATION, projects: ['packages/'] },
  ])(
    'no $name test Stryker runs, and no test of mutated code, imports a file the sandbox leaves out',
    async ({ sandbox, projects }) => {
      const config = await loadConfig(sandbox.stryker)
      const { included, excluded } = selection(sandbox.vitest)
      const files = included.flatMap((glob) =>
        globSync(glob, { cwd: REPO_ROOT }).map((file) => file.split(sep).join('/')),
      )
      // The scan reaches the tests of the mutated code in each project, so an empty result is not an empty scan.
      const mutated = files.filter((file) => testsMutatedCode(file, config))
      for (const project of projects) {
        expect(mutated.filter((file) => file.startsWith(project)).length).toBeGreaterThan(0)
      }
      expect(
        offenders(
          config,
          files,
          excluded,
          (file) => readFileSync(join(REPO_ROOT, file), 'utf8'),
          sandbox,
        ),
      ).toEqual([])
    },
  )
})
