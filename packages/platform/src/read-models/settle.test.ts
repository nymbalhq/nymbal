import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { InMemoryDocumentStore } from '../document-store/in-memory.js'
import { settle, type DocumentKey } from './settle.js'

// The rules of `settle` alone, over a scripted entity: each test asserts what the store holds afterwards. Real
// reprojections racing over real rows are in tests/integration/read-model-settle.test.ts.

/** Documents by `collection/key`: what a round builds, or what the store holds. */
type Docs = Record<string, number>

// The same key in two collections, so a document is told apart by both.
const IDS = ['products/a', 'products/b', 'by-category/a', 'by-category/b'] as const
/** Another entity's document, which nothing here may touch. */
const OTHER: Docs = { 'products/other': 0 }

const keyOf = (id: string): DocumentKey => {
  const [collection, key] = id.split('/') as [string, string]
  return { collection, key }
}

async function storeWith(docs: Docs): Promise<InMemoryDocumentStore> {
  const store = new InMemoryDocumentStore({ sweepIntervalMs: 0 })
  for (const [id, doc] of Object.entries(docs)) {
    const { collection, key } = keyOf(id)
    await store.put(collection, key, doc)
  }
  return store
}

async function held(store: InMemoryDocumentStore): Promise<Docs> {
  const docs: Docs = {}
  for (const id of [...IDS, ...Object.keys(OTHER)]) {
    const { collection, key } = keyOf(id)
    const doc = await store.get<number>(collection, key)
    if (doc !== null) docs[id] = doc
  }
  return docs
}

/** An entity whose rows build `rounds` one after another, then the last of them for good. */
function entity(rounds: readonly Docs[], deletes?: readonly string[]) {
  const script = {
    reads: 0,
    project: async () => {
      const round = rounds[Math.min(script.reads, rounds.length - 1)]!
      script.reads += 1
      return {
        puts: Object.entries(round).map(([id, doc]) => ({ ...keyOf(id), doc })),
        ...(deletes === undefined ? {} : { deletes: async () => deletes.map(keyOf) }),
      }
    },
  }
  return script
}

const arbDocs = fc.dictionary(fc.constantFrom(...IDS), fc.nat(2), { noNullPrototype: true })

/** One to three rounds, each unlike the one before it, the first building something. */
const arbRounds = fc
  .array(arbDocs, { minLength: 1, maxLength: 3 })
  .filter(
    (rounds) =>
      Object.keys(rounds[0]!).length > 0 &&
      rounds.every((r, i) => i === 0 || JSON.stringify(r) !== JSON.stringify(rounds[i - 1])),
  )

describe('settle', () => {
  it('property: an entity that stops changing within three rounds leaves exactly the documents of its last round, whatever earlier rounds wrote and whatever deletes names', async () => {
    await fc.assert(
      fc.asyncProperty(
        arbRounds,
        fc.option(fc.uniqueArray(fc.constantFrom(...IDS)), { nil: undefined }),
        async (rounds, deletes) => {
          const stale = Object.fromEntries((deletes ?? []).map((id) => [id, 9]))
          const store = await storeWith({ ...OTHER, ...stale })

          await settle(store, 'product p1', entity(rounds, deletes).project)

          expect(await held(store)).toEqual({ ...OTHER, ...rounds.at(-1) })
        },
      ),
      {
        examples: [
          // Three rounds that differ are allowed, and a key only the first one built goes.
          [
            [{ 'products/a': 0, 'by-category/a': 0 }, { 'products/a': 1 }, { 'products/a': 2 }],
            undefined,
          ],
          // Its rows go after the first write, and nothing names what that write left.
          [[{ 'products/a': 0 }, {}], undefined],
          // A key the round builds is also named to delete.
          [[{ 'products/a': 0 }], ['products/a', 'products/b']],
        ],
      },
    )
  })

  it('an entity that builds nothing loses the documents deletes names; with none to name, its rows are read once and the store is as it was', async () => {
    const before = { ...OTHER, 'products/a': 9 }

    const store = await storeWith(before)
    await settle(store, 'product p1', entity([{}], ['products/a']).project)
    expect(await held(store)).toEqual(OTHER)

    const untouched = await storeWith(before)
    const nothing = entity([{}])
    await settle(untouched, 'product p1', nothing.project)
    expect({ docs: await held(untouched), reads: nothing.reads }).toEqual({
      docs: before,
      reads: 1,
    })
  })

  it('an entity still changing after three rounds throws by name, with the keys its rows no longer build removed and the kept ones in place; a retry ends with its last round alone', async () => {
    const store = await storeWith({ ...OTHER, 'by-category/b': 9 })
    const restless = entity(
      [
        { 'products/a': 0, 'products/b': 0 },
        { 'products/a': 1 },
        { 'products/a': 2, 'by-category/a': 2 },
        { 'products/a': 3 },
      ],
      ['products/a', 'by-category/b'],
    )

    await expect(settle(store, 'product p1', restless.project)).rejects.toThrow(
      'product p1 did not settle in 3 rounds',
    )
    expect(await held(store)).toEqual({ ...OTHER, 'products/a': 2 })

    await settle(store, 'product p1', restless.project)
    expect(await held(store)).toEqual({ ...OTHER, 'products/a': 3 })
  })
})
