import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runGuidance } from '../../src/night-shift/guidance.js'
import { adminSession, type AdminSession } from '../support/audit-http.js'
import {
  briefOf,
  depsFor,
  guidanceColumns,
  guidanceModel,
  seedGuided,
  type GuidanceReply,
} from '../support/guidance.js'
import { serveKernel, type ServedKernel } from '../support/http.js'
import { createKernel, type Kernel } from '../support/kernel.js'
import { NOW, RUN_DAY, resetNight } from '../support/night-shift.js'
import { openRaw, type RawReader } from '../support/raw.js'

// Guidance on SQLite through `runGuidance` over a served kernel, with the model a stand-in in-process whose reply about
// one insight the provider declined part way: that insight's guidance is never published, and the pass goes on.

let k: Kernel
let served: ServedKernel
let raw: RawReader
let admin: AdminSession

beforeAll(async () => {
  k = await createKernel({
    dialect: 'sqlite',
    appOptions: { nightShift: { intervalMs: 3_600_000, now: () => NOW } },
  })
  served = await serveKernel(k)
  raw = openRaw(k.dialect, k.target)
  admin = await adminSession(k, served.baseUrl)
  await resetNight(k)
}, 60_000)

afterAll(async () => {
  await raw?.close()
  await served?.stop()
})

describe('AC-7: a guidance turn the provider declined is never published', () => {
  const DECLINED = 'Refunds rose above the usual rate.'
  const TEXT = 'Look at what sits behind the orders figure and act on what you find.'

  it('AC-7: a turn declined after some text leaves its insight failed with no guidance, in the columns and the brief, while the next insight still gets its turn and its text', async () => {
    const declined = await seedGuided(k, {
      job: 'refund-rate',
      subject: 'store',
      runDay: RUN_DAY,
      severity: 'critical',
      summary: DECLINED,
      createdAt: NOW,
    })
    const next = await seedGuided(k, {
      job: 'demand',
      subject: 'orders',
      runDay: RUN_DAY,
      severity: 'warning',
      summary: 'Paid orders fell well below the usual week.',
      createdAt: NOW,
    })
    const model = guidanceModel((request): GuidanceReply => {
      const prompt = request.messages[0]?.role === 'user' ? request.messages[0].content : ''
      return prompt.includes(DECLINED)
        ? { text: 'Look at the refunds and then', stopReason: 'refusal' }
        : { text: TEXT }
    })

    const runs = await runGuidance(depsFor(k, model.ai), RUN_DAY)

    expect(runs.map((r) => [r.insightId, r.status])).toEqual([
      [declined, 'failed'],
      [next, 'written'],
    ])
    expect(model.turns().length).toBe(runs.length)
    const columns = await guidanceColumns(raw)
    expect([columns.get(declined), columns.get(next)]).toEqual([
      { guidance: null, status: 'failed' },
      { guidance: TEXT, status: 'written' },
    ])
    const brief = await briefOf(admin)
    expect([brief.get(declined)?.guidance, brief.get(next)?.guidance]).toEqual([null, TEXT])
  })
})
