import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ToolDefinition } from '@nymbalhq/types'
import { toolsOf } from '../../src/mcp/registry.js'
import { RouteTable, recordingAdapter } from '../../src/mcp/route-table.js'
import { routeSchemas } from '../../src/routes/schemas.js'
import { createKernel, type Kernel } from '../support/kernel.js'

// The Heartbeat screen's two routes are the merchant's own: what the store's checks found, and a test notification to
// its channels. Each is served, and none is a tool an agent can call, over a route table filled the way attachHttp
// fills the app's own.

const HEARTBEAT_ROUTES = ['GET /api/admin/heartbeat', 'POST /api/admin/notifications/test']

let kernel: Kernel
let table: RouteTable
let tools: ToolDefinition[]

beforeAll(async () => {
  kernel = await createKernel({ dialect: 'sqlite' })
  table = new RouteTable()
  const nothing = {
    registerRoute() {},
    registerStreamRoute() {},
    registerMiddleware() {},
    setDefaultHeaders() {},
    async start() {},
    async stop() {},
  }
  await kernel.app.attachHttp(recordingAdapter(table, nothing), { adminRoot: null })
  tools = toolsOf(table)
}, 30_000)

afterAll(async () => {
  await kernel?.close()
})

describe('AC-11: the heartbeat routes are kept from agents', () => {
  it('AC-11: the report and the test notification are registered, and neither is in the agent tool list', () => {
    const served = HEARTBEAT_ROUTES.filter((key) => table.keys().includes(key))
    const asTools = tools
      .map((t) => `${t.route.method} ${t.route.path}`)
      .filter((key) => HEARTBEAT_ROUTES.includes(key))

    expect(served).toEqual(HEARTBEAT_ROUTES)
    expect(asTools).toEqual([])
    // Each is kept by its schema entry, not by chance: both say `tool: false`.
    expect(served.map((key) => routeSchemas[key]?.tool)).toEqual(served.map(() => false))
  })
})
