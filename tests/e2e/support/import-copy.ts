import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { startAiStandIn } from '../../support/ai-stand-in'
import { cliEnv, runCli } from '../../support/doctor'
import { importCopyScript, thinProduct } from '../../support/import-copy-model'
import { project, workspace } from '../../support/project'
import { startWooCommerceServer } from '../../support/woocommerce-server'

// A real `nymbal import` into the SQLite file a running API serves, as a merchant runs it beside an open shop: the
// built CLI in a project of its own, its WooCommerce source and its AI provider stand-ins on this machine. The API
// itself has no AI.

export interface SourceProduct {
  name: string
  slug: string
}

export const sourceProducts = (n: number): SourceProduct[] =>
  Array.from({ length: n }, (_, i) => ({
    name: `Plain Shelf ${i + 1}`,
    slug: `plain-shelf-${i + 1}`,
  }))

/** The import of `products` with AI copy into `sqlitePath`, run to its exit; what it printed. */
export async function importWithCopy(
  products: readonly SourceProduct[],
  sqlitePath: string,
): Promise<{ code: number; out: string; aiRequests: number }> {
  const model = await startAiStandIn('anthropic', 'script', importCopyScript)
  const woo = await startWooCommerceServer({
    imagesPerProduct: 0,
    extraProducts: products.map((p, i) => thinProduct(9000 + i, p.name, p.slug)),
  })
  // The fixtures' own products come first: only `products` are imported.
  woo.source.products.splice(0, woo.source.products.length - products.length)
  const dir = project(workspace('@nymbalhq/ai-anthropic'), { prefix: 'nymbal-e2e-import-' })
  try {
    const native = { provider: 'native' }
    const config = {
      store: { name: 'Nymbal Dev', currency: 'GBP', locale: 'en-GB', timezone: 'Europe/London' },
      template: 'astro',
      infrastructure: {
        commandStore: 'sqlite',
        documentStore: { provider: 'in-memory' },
        eventBus: { provider: 'in-process' },
      },
      security: { adapter: 'middleware' },
      commerce: {
        payments: native,
        email: native,
        reviews: native,
        search: native,
        analytics: native,
        shipping: native,
        tax: native,
        ai: { provider: 'anthropic', config: { apiKey: 'sk-ant-e2e-import', baseUrl: model.url } },
      },
      http: { adapter: 'fastify' },
      deployment: { strategy: 'standard' },
    }
    writeFileSync(
      join(dir, 'nymbal.config.ts'),
      `export default ${JSON.stringify(config, null, 2)}\n`,
    )
    const source = ['--source', 'woocommerce', '--url', woo.url, '--key', 'k', '--secret', 's']
    const run = await runCli(['import', ...source, '--entities', 'products'], {
      cwd: dir,
      env: cliEnv({ NYMBAL_SQLITE_PATH: sqlitePath }),
      timeoutMs: 120_000,
    })
    return { code: run.code, out: run.out, aiRequests: model.requests.length }
  } finally {
    await woo.close()
    await model.close()
    rmSync(dir, { recursive: true, force: true })
  }
}
