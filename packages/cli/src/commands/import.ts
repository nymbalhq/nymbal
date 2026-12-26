import { defineCommand } from 'citty'
import { intro, outro, text, select, spinner, isCancel, cancel } from '@clack/prompts'
import p from 'picocolors'
import { loadProject } from '../utils/project.js'
import {
  createApp,
  createLogger,
  newCorrelationId,
  runAsActor,
  runWithCorrelation,
} from '@nymbalhq/platform'
import {
  ImportSinceError,
  ImportStateError,
  loadState,
  resolveSince,
  runWooCommerceImport,
  writeReport,
  type ImportEntity,
  type ImportState,
  type ProgressEvent,
  type SinceByEntity,
} from '@nymbalhq/importers'
import { join } from 'node:path'
import { getCliVersion } from '../utils/version.js'
import { runImportPlan } from './import-plan.js'
import { runImportRollback } from './import-rollback.js'
import { runPasswordHashImport } from './import-password-hashes.js'

const IMPORT_ENTITIES = [
  'categories',
  'products',
  'customers',
  'orders',
  'reviews',
] as const satisfies readonly ImportEntity[]
const DEFAULT_ENTITIES = [
  'categories',
  'products',
  'customers',
  'orders',
] as const satisfies readonly ImportEntity[]

function printProgress(event: ProgressEvent): void {
  if (event.kind === 'phase') {
    console.log(p.cyan(`  → ${event.phase}`))
  } else if (event.kind === 'progress') {
    const pct = Math.round((event.done / event.total) * 100)
    process.stdout.write(`\r  ${event.entity}: ${event.done}/${event.total} (${pct}%)  `)
    if (event.done >= event.total) process.stdout.write('\n')
  } else if (event.kind === 'error') {
    console.log(p.red(`  ✗ ${event.phase} [${event.id}]: ${event.message}`))
  }
}

export const importCommand = defineCommand({
  meta: {
    name: 'import',
    description: 'Migrate content from WooCommerce (or other sources) into Nymbal',
  },
  args: {
    source: {
      type: 'string',
      description: 'Import source (woocommerce)',
    },
    url: {
      type: 'string',
      description: 'Store URL (e.g. https://mystore.com)',
    },
    key: {
      type: 'string',
      description: 'WooCommerce Consumer Key (or set WOOCOMMERCE_KEY env var)',
    },
    secret: {
      type: 'string',
      description: 'WooCommerce Consumer Secret (or set WOOCOMMERCE_SECRET env var)',
    },
    entities: {
      type: 'string',
      description: `Comma-separated list: ${IMPORT_ENTITIES.join(',')} (default: ${DEFAULT_ENTITIES.join(',')})`,
    },
    ai: {
      type: 'boolean',
      description: 'Enable AI enrichment (default: true)',
      default: true,
    },
    gdpr: {
      type: 'boolean',
      description: 'Anonymise customer PII (default: true)',
      default: true,
    },
    fresh: {
      type: 'boolean',
      description: 'Ignore previous progress and re-import',
      default: false,
    },
    concurrency: {
      type: 'string',
      description: 'Parallel import workers (default: 4)',
    },
    'untracked-stock': {
      type: 'string',
      description:
        'Stock for products WooCommerce does not count, when in stock or on backorder (default: 1000)',
    },
    'dry-run': {
      type: 'boolean',
      description:
        'Read the source and write nymbal-import-plan.json and .md (counts, collisions, unmapped fields, estimate); import nothing',
      default: false,
    },
    rollback: {
      type: 'boolean',
      description:
        'Remove every record the imports in this project created, from .nymbal-migration.json; needs no source or credentials',
      default: false,
    },
    yes: {
      type: 'boolean',
      description: 'With --rollback: remove without asking',
      default: false,
    },
    since: {
      type: 'string',
      description:
        'Bring over what changed in WooCommerce since the last finished import (last), a date (2026-10-01, UTC) or a date-time with a zone',
    },
    'password-hashes': {
      type: 'string',
      description:
        'Attach WordPress password hashes (email<TAB>hash per line, from WP-CLI) to imported customers with no password; needs security.auth.legacy.until and no source credentials',
    },
  },
  async run({ args, rawArgs }) {
    const sinceGiven = rawArgs.some((a) => a === '--since' || a.startsWith('--since='))
    const hashFile = args['password-hashes']
    if (hashFile !== undefined) {
      const conflicts = [
        ...(args.rollback ? ['--rollback'] : []),
        ...(sinceGiven ? ['--since'] : []),
        ...(args.fresh ? ['--fresh'] : []),
      ]
      if (conflicts.length > 0) {
        console.error(`--password-hashes cannot be combined with ${conflicts.join(', ')}`)
        process.exit(1)
      }
      if (args.source !== 'woocommerce') {
        console.error('--password-hashes needs --source woocommerce')
        process.exit(1)
      }
      const { config } = await loadProject()
      await runPasswordHashImport({
        config,
        file: hashFile,
        statePath: join(process.cwd(), '.nymbal-migration.json'),
        dryRun: args['dry-run'],
      })
      return
    }
    if (args.rollback) {
      const conflicts = [
        ...(args['dry-run'] ? ['--dry-run'] : []),
        ...(sinceGiven ? ['--since'] : []),
        ...(args.fresh ? ['--fresh'] : []),
      ]
      if (conflicts.length > 0) {
        console.error(`--rollback cannot be combined with ${conflicts.join(', ')}`)
        process.exit(1)
      }
    }
    if (args.since !== undefined && (args.fresh || args['dry-run'])) {
      console.error(`--since cannot be combined with ${args.fresh ? '--fresh' : '--dry-run'}`)
      process.exit(1)
    }

    const { config } = await loadProject()
    const projectRoot = process.cwd()
    const statePath = join(projectRoot, '.nymbal-migration.json')
    const isTTY = process.stdin.isTTY ?? false

    if (args.rollback) {
      intro(p.bold('Nymbal Import rollback'))
      await runImportRollback({
        config,
        statePath,
        yes: args.yes,
        isTTY,
        onProgress: printProgress,
      })
      return
    }

    const concurrencyArg = String(args.concurrency ?? '4')
    if (!/^\d+$/.test(concurrencyArg) || Number(concurrencyArg) < 1) {
      console.error(`--concurrency must be a whole number of 1 or more, got "${concurrencyArg}"`)
      process.exit(1)
    }
    const concurrency = Number(concurrencyArg)

    intro(p.bold('Nymbal Import'))

    // ── Resolve source ────────────────────────────────────────────────────────
    let source = args.source
    if (!source) {
      if (!isTTY) {
        console.error('--source is required (woocommerce)')
        process.exit(1)
      }
      const picked = await select({
        message: 'Source platform?',
        options: [{ value: 'woocommerce', label: 'WooCommerce' }],
      })
      if (isCancel(picked)) {
        cancel('Import cancelled')
        process.exit(0)
      }
      source = String(picked)
    }
    if (source !== 'woocommerce') {
      console.error(`Unsupported source: ${source}. Only 'woocommerce' is supported.`)
      process.exit(1)
    }

    // ── Resolve credentials ───────────────────────────────────────────────────
    let storeUrl = args.url
    if (!storeUrl) {
      if (!isTTY) {
        console.error('--url is required')
        process.exit(1)
      }
      const val = await text({
        message: 'Store URL?',
        placeholder: 'https://mystore.com',
        validate: (v) => (v.startsWith('http') ? undefined : 'Must be a URL'),
      })
      if (isCancel(val)) {
        cancel('Import cancelled')
        process.exit(0)
      }
      storeUrl = String(val)
    }

    let consumerKey = args.key ?? process.env['WOOCOMMERCE_KEY'] ?? ''
    if (!consumerKey) {
      if (!isTTY) {
        console.error('--key or WOOCOMMERCE_KEY is required')
        process.exit(1)
      }
      const val = await text({ message: 'Consumer Key?', placeholder: 'ck_...' })
      if (isCancel(val)) {
        cancel('Import cancelled')
        process.exit(0)
      }
      consumerKey = String(val)
    }

    let consumerSecret = args.secret ?? process.env['WOOCOMMERCE_SECRET'] ?? ''
    if (!consumerSecret) {
      if (!isTTY) {
        console.error('--secret or WOOCOMMERCE_SECRET is required')
        process.exit(1)
      }
      const val = await text({ message: 'Consumer Secret?', placeholder: 'cs_...' })
      if (isCancel(val)) {
        cancel('Import cancelled')
        process.exit(0)
      }
      consumerSecret = String(val)
    }

    // ── Resolve entity list ───────────────────────────────────────────────────
    let entityList: ImportEntity[]
    if (args.entities) {
      const names = args.entities.split(',').map((e) => e.trim())
      const unknown = names.filter((e) => !(IMPORT_ENTITIES as readonly string[]).includes(e))
      if (unknown.length > 0) {
        console.error(
          `Unknown entity: ${unknown.join(', ')}. Choose from ${IMPORT_ENTITIES.join(', ')}.`,
        )
        process.exit(1)
      }
      entityList = names as ImportEntity[]
    } else {
      entityList = [...DEFAULT_ENTITIES]
    }

    const aiEnabled = args.ai !== false
    const gdprEnabled = args.gdpr !== false

    if (args['dry-run']) {
      await runImportPlan({
        config,
        projectRoot,
        statePath,
        credentials: { url: storeUrl, consumerKey, consumerSecret },
        entities: entityList,
        gdpr: gdprEnabled,
        concurrency,
        onProgress: printProgress,
      })
      return
    }

    // A state file that cannot be read holds what earlier runs created: stop before the store is opened.
    let saved: ImportState | null = null
    try {
      saved = await loadState(statePath)
    } catch (err) {
      if (!(err instanceof ImportStateError)) throw err
      console.error(err.message)
      process.exit(1)
    }

    let since: SinceByEntity | undefined
    if (args.since !== undefined) {
      if (saved !== null && saved.phase !== 'done') {
        console.error(
          'The last import has not finished: run nymbal import to finish it, then nymbal import --since.',
        )
        process.exit(1)
      }
      try {
        since = resolveSince(args.since, saved)
      } catch (err) {
        if (!(err instanceof ImportSinceError)) throw err
        console.error(err.message)
        process.exit(1)
      }
    }

    // ── Bootstrap app ─────────────────────────────────────────────────────────
    const loadSpin = spinner()
    loadSpin.start('Starting platform…')
    // The outro is the import's output: the store's own logs only when something goes wrong.
    const logger = createLogger({
      level: process.env['LOG_LEVEL'] ?? 'warn',
      base: { store: config.store.name },
    })
    const app = await createApp(config, { version: getCliVersion(), logger })
    loadSpin.stop('Platform ready')

    try {
      // One run is one operation: every event the import causes carries one id, and every write it makes is the
      // import's, one audit entry per record written.
      const report = await runWithCorrelation(newCorrelationId('import:woocommerce'), () =>
        runAsActor({ kind: 'import', id: 'woocommerce' }, () =>
          runWooCommerceImport(
            {
              credentials: { url: storeUrl, consumerKey, consumerSecret },
              entities: entityList,
              ai: aiEnabled,
              gdpr: gdprEnabled,
              fresh: args.fresh,
              concurrency,
              projectRoot,
              currency: config.store.currency,
              pricesIncludeTax: config.store.pricesIncludeTax,
              statePath,
              ...(args['untracked-stock'] !== undefined && {
                untrackedStock: Number(args['untracked-stock']),
              }),
              ...(since !== undefined && { since }),
            },
            {
              services: app.services,
              repos: app.repos,
              adapters: { ai: app.adapters.ai, reviews: app.adapters.reviews },
              media: app.platform.media,
              onProgress: printProgress,
            },
          ),
        ),
      )

      const reportPath = await writeReport(report, projectRoot, config.store.name)
      const aiFailed = report.enriched.failed
      const aiFailures =
        aiFailed > 0 ? `${aiFailed} AI copy ${aiFailed === 1 ? 'failure' : 'failures'}, ` : ''

      // After a delta, each total says how many of its records this run brought over.
      const isDelta = report.since !== undefined
      const total = (
        entity: ImportEntity,
        map: 'wcToNymbalProduct' | 'wcToNymbalCustomer' | 'wcToNymbalOrder' | 'wcToNymbalCategory',
      ) => {
        const n = report.imported[entity]
        if (!isDelta) return String(n)
        return `${n} (${n - Object.keys(saved?.[map] ?? {}).length} new)`
      }
      outro(
        [
          p.green('✓ Import complete'),
          `  Products:   ${total('products', 'wcToNymbalProduct')}`,
          `  Customers:  ${total('customers', 'wcToNymbalCustomer')}`,
          `  Orders:     ${total('orders', 'wcToNymbalOrder')}`,
          `  Categories: ${total('categories', 'wcToNymbalCategory')}`,
          ...(isDelta
            ? [
                `  Updated products: ${report.updated.products}`,
                `  Changed orders not updated: ${report.changedNotUpdated.orders}`,
              ]
            : []),
          aiEnabled && app.adapters.ai !== null
            ? `  AI copy proposed: ${report.enriched.proposed} products`
            : `  AI enrichment: off (${aiEnabled ? 'the ai provider is none' : '--no-ai'})`,
          // Every run's copy still waiting, so a merchant who imported with AI before is told after any later run.
          ...(report.copyWaiting > 0
            ? [
                `  AI copy: ${report.copyWaiting} ${report.copyWaiting === 1 ? 'product' : 'products'} waiting for approval in the admin's Inbox`,
              ]
            : []),
          ...(aiFailed > 0
            ? [
                p.yellow(
                  `  AI copy failed: ${aiFailed} ${aiFailed === 1 ? 'product' : 'products'} — see report`,
                ),
              ]
            : []),
          ...(report.errors.length > 0 || report.warnings.length > 0 || aiFailed > 0
            ? [
                p.yellow(
                  `  ⚠ ${report.errors.length} errors, ${aiFailures}${report.warnings.length} to review before launch — see report`,
                ),
              ]
            : []),
          ``,
          `  Report: ${reportPath}`,
          `  Next:   ${p.bold('nymbal dev')}`,
        ].join('\n'),
      )
    } finally {
      // A command answers before its mail and other effects; deliver them before the app stops.
      await app.relay.drain()
      await app.stop()
    }
  },
})
