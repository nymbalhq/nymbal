import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { APIRequestContext } from '@playwright/test'
import { signInAsAdmin } from '../../support/admin'
import { adminToken } from '../../support/checkout'
import { csrf } from '../../support/csrf'
import { expect, test } from '../../support/fixtures'
import { importWithCopy, sourceProducts } from '../../support/import-copy'
import { proposeProduct, readProposal } from '../../support/proposals'
import { CLI_BIN, cliEnv, REPO_ROOT } from '../../../support/doctor'
import { groundedCopy } from '../../../support/import-copy-model'
import { freePort } from '../../../support/ports'

// Copy an import wrote waits in the Inbox's Import copy tab and is approved all at once. The import is a process of its
// own beside a running store, and delivers whatever events it finds in that store's log, so the store is this
// journey's: an API on a free port and a new SQLite file, which no other journey and no earlier attempt has written.

const ADMIN_DIST = join(REPO_ROOT, 'apps', 'admin', 'dist')
const READY_WITHIN_MS = 30_000
const EXIT_WITHIN_MS = 10_000

interface Api {
  child: ChildProcess
  exited: Promise<void>
}

/** `nymbal dev --api-only --port <port>` on `sqlitePath`, serving the admin, answering `/health` before this returns. */
async function startApi(port: number, sqlitePath: string): Promise<Api> {
  const child = spawn(process.execPath, [CLI_BIN, 'dev', '--api-only', '--port', String(port)], {
    cwd: REPO_ROOT,
    env: cliEnv({ NYMBAL_SQLITE_PATH: sqlitePath, NYMBAL_ADMIN_DIST: ADMIN_DIST }),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  child.stdout.on('data', (b: Buffer) => (out += b.toString()))
  child.stderr.on('data', (b: Buffer) => (out += b.toString()))
  let gone = false
  const exited = new Promise<void>((resolve) =>
    child.once('exit', () => {
      gone = true
      resolve()
    }),
  )
  const deadline = Date.now() + READY_WITHIN_MS
  while (Date.now() < deadline && !gone) {
    const up = await fetch(`http://localhost:${port}/health`, { signal: AbortSignal.timeout(1000) })
      .then((r) => r.ok)
      .catch(() => false)
    if (up) return { child, exited }
    await new Promise((r) => setTimeout(r, 200))
  }
  if (!gone) child.kill('SIGKILL')
  throw new Error(`the journey's API did not answer /health on :${port}:\n${out.slice(-2000)}`)
}

async function stopApi({ child, exited }: Api): Promise<void> {
  child.kill('SIGTERM')
  const timer = setTimeout(() => child.kill('SIGKILL'), EXIT_WITHIN_MS)
  await exited
  clearTimeout(timer)
}

interface Product {
  id: string
  name: string
  description: string
  shortDescription: string
  seoTitle: string
  seoDescription: string
}
/** How each audited command `query` finds ended. */
async function activity(
  request: APIRequestContext,
  base: string,
  token: string,
  query: Record<string, string>,
): Promise<Array<{ outcome: string }>> {
  const res = await request.get(`${base}/api/admin/activity?${new URLSearchParams(query)}`, {
    headers: { authorization: `Bearer ${token}` },
  })
  expect(res.status(), `GET /api/admin/activity: ${await res.text()}`).toBe(200)
  return ((await res.json()) as { data: Array<{ outcome: string }> }).data
}

test.describe('Admin inbox: copy an import wrote', () => {
  // Kills: an import that saves copy to the product; a run that approves only the tab's first page, another tab's row,
  // or everything twice on a double click; a shop that never shows what was approved.
  test('AC-17: after a real nymbal import beside the running store, every product still has its imported text and its copy waits in Import copy, not Pending; with one product renamed and one deleted since, a double-clicked Confirm on Approve all applies each other copy once to the shop, leaves the renamed one waiting, fails the deleted one and touches no agent’s proposal', async ({
    browser,
    request,
  }) => {
    test.setTimeout(240_000)
    const port = await freePort()
    const base = `http://localhost:${port}`
    const dir = mkdtempSync(join(tmpdir(), 'nymbal-e2e-import-copy-'))
    const sqlitePath = join(dir, 'nymbal.db')
    let api: Api | undefined
    const context = await browser.newContext({ baseURL: `${base}/admin/` })
    try {
      api = await startApi(port, sqlitePath)
      // More than one page of the tab.
      const N = 55
      const token = await adminToken(request, base)
      const asAdmin = { authorization: `Bearer ${token}` }
      const agents = await proposeProduct(request, token, 'Proposed by an agent.', base)
      const products = sourceProducts(N)

      const imported = await importWithCopy(products, sqlitePath)
      expect(imported.code, imported.out.slice(-3000)).toBe(0)
      expect(imported.aiRequests).toBe(N)

      /** A product's name and four texts, as the API at `path` answers it. */
      const textAt = async (path: string, headers: Record<string, string> = {}) => {
        const res = await request.get(`${base}${path}`, { headers })
        if (res.status() !== 200) return `GET ${path}: ${res.status()}`
        const { data } = (await res.json()) as { data: Product }
        const { name, description, shortDescription, seoTitle, seoDescription } = data
        return { name, description, shortDescription, seoTitle, seoDescription }
      }
      const asImported = (name: string) => ({
        name,
        description: `About the ${name}.`,
        shortDescription: '',
        seoTitle: name,
        seoDescription: '',
      })
      const ids = new Map<string, string>()
      for (const p of products) {
        const res = await request.get(`${base}/api/admin/products/${p.slug}`, { headers: asAdmin })
        expect(res.status(), `${p.slug}: ${await res.text()}`).toBe(200)
        ids.set(p.slug, ((await res.json()) as { data: Product }).data.id)
        expect(await textAt(`/api/admin/products/${p.slug}`, asAdmin)).toEqual(asImported(p.name))
      }

      const page = await context.newPage()
      await signInAsAdmin(page)
      await page.goto('inbox')
      await page.getByTestId('admin-inbox-tab-pending').click()
      const rows = page.locator('[data-testid^="admin-inbox-row-"]')
      await expect(page.getByTestId(`admin-inbox-row-${agents.id}`)).toContainText(agents.slug, {
        timeout: 15_000,
      })
      await expect(rows.filter({ hasText: 'Plain Shelf' })).toHaveCount(0)
      const tab = page.getByTestId('admin-inbox-tab-import')
      await expect(tab).toHaveText(`Import copy (${N})`)
      await tab.click()
      await expect(rows.filter({ hasText: 'Plain Shelf' })).toHaveCount(50, { timeout: 15_000 })
      await expect(page.getByTestId(`admin-inbox-row-${agents.id}`)).toBeHidden()

      const [renamed, deleted, ...rest] = products as [
        (typeof products)[number],
        (typeof products)[number],
        ...typeof products,
      ]
      const newName = `Renamed ${renamed.name}`
      const patched = await request.patch(`${base}/api/admin/products/${ids.get(renamed.slug)!}`, {
        headers: { ...(await csrf(request, base)), ...asAdmin },
        data: { name: newName },
      })
      expect(patched.status(), await patched.text()).toBe(200)
      const removed = await request.delete(`${base}/api/admin/products/${ids.get(deleted.slug)!}`, {
        headers: { ...(await csrf(request, base)), ...asAdmin },
      })
      expect(removed.ok(), await removed.text()).toBe(true)

      let approvals = 0
      page.on('request', (r) => {
        const { pathname } = new URL(r.url())
        if (r.method() === 'POST' && /^\/api\/admin\/proposals\/[^/]+\/approve$/.test(pathname))
          approvals += 1
      })
      await page.getByTestId('admin-inbox-bulk-approve').click()
      await expect(page.getByRole('dialog')).toContainText(String(N))
      await page.getByTestId('admin-inbox-bulk-confirm').dblclick()

      const result = page.getByTestId('admin-inbox-bulk-result')
      await expect(result).toContainText(`Approved ${N - 2}`, { timeout: 90_000 })
      await expect(result).toContainText(/(?<!\d)1 left/)
      await expect(result).toContainText(/(?<!\d)1 failed/)
      expect(approvals).toBe(N)

      for (const p of rest) {
        await expect
          .poll(() => textAt(`/api/products/${p.slug}`), { message: p.slug, timeout: 15_000 })
          .toEqual({ name: p.name, ...groundedCopy(p.name) })
        const updates = await activity(request, base, token, {
          subject: ids.get(p.slug)!,
          command: 'product.update',
        })
        expect(updates.map((e) => e.outcome)).toEqual(['applied'])
      }
      expect(await textAt(`/api/admin/products/${renamed.slug}`, asAdmin)).toEqual({
        ...asImported(renamed.name),
        name: newName,
      })
      await expect(rows.filter({ hasText: ids.get(renamed.slug)! })).toHaveCount(1, {
        timeout: 15_000,
      })
      await expect(rows.filter({ hasText: 'Plain Shelf' })).toHaveCount(1)
      expect((await readProposal(request, token, agents.id, base)).status).toBe('pending')
    } finally {
      await context.close()
      if (api !== undefined) await stopApi(api)
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
