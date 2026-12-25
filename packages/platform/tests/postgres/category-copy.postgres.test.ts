import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { EVT_CATEGORY_UPDATED } from '@nymbalhq/types'
import { eventsAfter, payloadOf } from '../support/correlation.js'
import { createKernel, type Kernel } from '../support/kernel.js'
import { maxSeq } from '../support/outbox.js'
import { createDatabase, postgresServerUrl, type TestDatabase } from '../support/postgres.js'
import { openRaw, type RawReader } from '../support/raw.js'

// A category's SEO title, SEO description and buying guide on Postgres, where the columns are their own migration and
// the repository's writes their own statements. A fresh database for the file. Refuses to load without
// NYMBAL_TEST_POSTGRES_URL.

const serverUrl = postgresServerUrl()

describe('a category’s SEO fields and buying guide (postgres)', () => {
  let db: TestDatabase
  let k: Kernel
  let raw: RawReader

  beforeAll(async () => {
    db = await createDatabase(serverUrl, 'category_copy')
    k = await createKernel({ dialect: 'postgres', postgresUrl: db.url })
    raw = openRaw(k.dialect, k.target)
  }, 60_000)

  afterAll(async () => {
    await raw?.close()
    await k?.close()
    await db?.drop()
  })

  // Kills: a Postgres insert or update that drops a key, or a column that reads null for a category without copy.
  it('AC-1: a category created without the three reads each as an empty string; create and update given them store and answer them; an update naming one leaves every other field as it was, and category.updated carries the row', async () => {
    const plain = await k.services.category.create({ slug: 'plain', name: 'Plain' })
    const readPlain = await k.services.category.getById(plain.id)
    expect([readPlain.seoTitle, readPlain.seoDescription, readPlain.guide]).toEqual(['', '', ''])
    expect(readPlain).toEqual(plain)

    const given = {
      slug: 'lamps',
      name: 'Lamps',
      description: 'Kept as it was',
      position: 3,
      parentId: plain.id,
      seoTitle: 'Reading lamps for every desk',
      seoDescription: 'Warm, dimmable lamps.',
      guide: 'Start with the bulb.\n\nThen the shade.',
    }
    const created = await k.services.category.create(given)
    expect(created).toMatchObject(given)
    expect(await k.services.category.getById(created.id)).toEqual(created)

    const patches: Array<{
      name?: string
      seoTitle?: string
      seoDescription?: string
      guide?: string
    }> = [{ guide: 'One paragraph.' }, { seoTitle: '' }, { seoDescription: 'Lamps, dimmable.' }]
    let before = created
    for (const patch of patches) {
      const seq = await maxSeq(raw)
      const updated = await k.services.category.update(created.id, patch)
      expect(updated).toEqual({ ...before, ...patch })
      expect(await k.services.category.getById(created.id)).toEqual(updated)
      const events = (await eventsAfter(raw, seq)).filter((e) => e.type === EVT_CATEGORY_UPDATED)
      expect(events.map(payloadOf)).toEqual([{ category: updated }])
      before = updated
    }
  })
})
