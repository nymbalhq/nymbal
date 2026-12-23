import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { cliEnv, MIGRATIONS_ROOT, runCli } from '../../../../tests/support/doctor.js'
import {
  settingsGroup,
  startWooCommerceServer,
  type WooCommerceServer,
} from '../../../../tests/support/woocommerce-server.js'

// `nymbal import` gives the import the store's `store.pricesIncludeTax`, so a WooCommerce store whose prices include
// tax is named in the migration's warnings when the Nymbal store's do not. Through the built CLI (`pnpm build` first)
// against the WooCommerce fixture server, whose settings answer GBP, kg, cm and prices that include tax, on a SQLite
// project. The warnings are read from the state file the import leaves.

const servers: WooCommerceServer[] = []
const dirs: string[] = []

afterAll(async () => {
  for (const s of servers.splice(0)) await s.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function project(pricesIncludeTax: boolean): { dir: string; env: NodeJS.ProcessEnv } {
  const dir = mkdtempSync(join(tmpdir(), 'import-prices-include-tax-'))
  dirs.push(dir)
  const config = {
    store: {
      name: 'import-prices-include-tax',
      currency: 'GBP',
      locale: 'en-GB',
      timezone: 'Europe/London',
      pricesIncludeTax,
    },
    template: 'astro',
    infrastructure: {
      commandStore: 'sqlite',
      documentStore: { provider: 'in-memory' },
      eventBus: { provider: 'in-process' },
    },
    security: { adapter: 'middleware' },
    commerce: {
      payments: { provider: 'native' },
      email: { provider: 'native', config: { transport: 'console' } },
      reviews: { provider: 'native' },
      search: { provider: 'native' },
      analytics: { provider: 'native' },
      shipping: { provider: 'native' },
      tax: { provider: 'native' },
      ai: { provider: 'none' },
    },
    http: { adapter: 'fastify', port: 3999, host: '127.0.0.1' },
    deployment: { strategy: 'standard' },
  }
  writeFileSync(
    join(dir, 'nymbal.config.ts'),
    `export default ${JSON.stringify(config, null, 2)}\n`,
  )
  symlinkSync(MIGRATIONS_ROOT, join(dir, 'migrations'), 'dir')
  return { dir, env: cliEnv({ NYMBAL_SQLITE_PATH: join(dir, 'nymbal.db') }) }
}

interface State {
  warnings: Array<{ phase: string; message: string }>
  wcToNymbalProduct: Record<string, string>
}

describe('nymbal import and inclusive prices', () => {
  it('AC-10: against a WooCommerce store whose prices include tax, a project with store.pricesIncludeTax false gets the one settings warning naming it, one with true gets none, and both import every product', async () => {
    const woo = await startWooCommerceServer({
      imagesPerProduct: 0,
      settings: {
        general: settingsGroup({ woocommerce_currency: 'GBP' }),
        products: settingsGroup({
          woocommerce_weight_unit: 'kg',
          woocommerce_dimension_unit: 'cm',
          woocommerce_notify_low_stock_amount: '2',
        }),
        tax: settingsGroup({
          woocommerce_prices_include_tax: 'yes',
          woocommerce_calc_taxes: 'yes',
        }),
      },
    })
    servers.push(woo)

    const runs = []
    for (const pricesIncludeTax of [false, true]) {
      const p = project(pricesIncludeTax)
      const migrated = await runCli(['migrate'], { cwd: p.dir, env: p.env, timeoutMs: 120_000 })
      const imported = await runCli(
        [
          'import',
          '--source',
          'woocommerce',
          '--url',
          woo.url,
          '--key',
          'k',
          '--secret',
          's',
          '--no-ai',
        ],
        { cwd: p.dir, env: p.env, timeoutMs: 120_000 },
      )
      expect(
        [migrated.code, imported.code],
        migrated.out.slice(-2000) + imported.out.slice(-3000),
      ).toEqual([0, 0])
      const state = JSON.parse(readFileSync(join(p.dir, '.nymbal-migration.json'), 'utf8')) as State
      runs.push({
        pricesIncludeTax,
        settings: state.warnings
          .filter((w) => w.phase === 'settings')
          .map((w) => w.message.includes('store.pricesIncludeTax')),
        products: Object.keys(state.wcToNymbalProduct).length,
      })
    }

    expect(runs).toEqual([
      { pricesIncludeTax: false, settings: [true], products: woo.products.length },
      { pricesIncludeTax: true, settings: [], products: woo.products.length },
    ])
  }, 300_000)
})
