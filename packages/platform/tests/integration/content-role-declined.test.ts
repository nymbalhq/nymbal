import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runContentRole } from '../../src/roles/content.js'
import { assistantStore, viewsOf, type AssistantStore } from '../support/assistant.js'
import {
  contentDeps,
  dayOf,
  goodCopy,
  json,
  seedProduct,
  type RunReport,
} from '../support/content-role.js'

// The content role on SQLite through the Anthropic adapter, its provider the Anthropic stand-in in `script` mode
// (tests/support/ai-stand-in.ts): a product the provider declines with no output does not block the role.

let store: AssistantStore

beforeAll(async () => {
  store = await assistantStore()
}, 60_000)

afterAll(async () => {
  await store?.close()
})

describe('AC-13: a product the provider declines does not block the content role', () => {
  it('AC-13: a run whose first product is declined with no output records it withheld unparsed, asks about the next product and is not stopped; a second run does not ask about the declined one', async () => {
    const k = store.kernel
    const declined = await seedProduct(k, { name: 'Alder Tote', at: dayOf(0) })
    const next = await seedProduct(k, { name: 'Birch Tote', at: dayOf(1) })
    const textOf = (view: ReturnType<typeof viewsOf>[number]) =>
      [view.system, ...view.turns.map((t) => t.content)].join('\n')
    store.standIn.script = (view) =>
      textOf(view).includes(declined.name)
        ? { stop: 'refusal' }
        : { text: json(goodCopy(next.name)) }
    const ai = k.app.adapters.ai!
    const asked = (from: number) =>
      viewsOf(store.standIn)
        .slice(from)
        .map((view) => [declined, next].find((p) => textOf(view).includes(p.name))?.id ?? null)

    const first: RunReport = await runContentRole(contentDeps(k, ai))
    const firstAsked = asked(0)
    const second: RunReport = await runContentRole(contentDeps(k, ai))

    expect(firstAsked).toEqual([declined.id, next.id])
    expect(first.stopped).toBeNull()
    expect(first.withheld.map((w) => [w.productId, w.reason])).toEqual([[declined.id, 'unparsed']])
    expect(first.proposed.map((p) => p.productId)).toEqual([next.id])
    expect(asked(firstAsked.length).filter((id) => id === declined.id)).toEqual([])
    expect(second.stopped).toBeNull()
  })
})
