import { act, fireEvent, waitFor } from '@testing-library/react'
import type { NoteEntry } from '@/types'

// The notes of an order or a customer as the server keeps them, and what a merchant does in the box that adds one.

const AT = '2026-11-02T10:00:00.000Z'

/**
 * The notes each record holds, by its id. As both note routes do, a post appends the text trimmed and refuses a blank
 * one. A post for a held record waits for `release`.
 */
export function noteStore(seed: Record<string, NoteEntry[]> = {}) {
  const notes = new Map(Object.entries(seed))
  const sent: Array<{ id: string; body: unknown }> = []
  const heldIds = new Set<string>()
  const waiting: Array<() => void> = []
  const of = (id: string) => notes.get(id) ?? []
  return {
    of,
    /** Every post, in the order sent, held ones included. */
    sent,
    hold: (id: string) => {
      heldIds.add(id)
    },
    release: () => {
      heldIds.clear()
      waiting.splice(0).forEach((open) => open())
    },
    /** Answers `POST …/:id/notes`; `invalidCode` is the route's code for a blank note. */
    async post(id: string, body: { body?: string } | undefined, invalidCode: string) {
      sent.push({ id, body: body?.body })
      if (heldIds.has(id)) await new Promise<void>((resolve) => waiting.push(resolve))
      const text = body?.body?.trim() ?? ''
      if (text === '') {
        return {
          status: 400,
          body: { error: { code: invalidCode, message: 'note body required' } },
        }
      }
      const note: NoteEntry = { body: text, actor: 'admin:u-admin', at: AT }
      notes.set(id, [...of(id), note])
      return { status: 200, body: { data: { note } } }
    },
  }
}

export type NoteStore = ReturnType<typeof noteStore>

/** Sets the box's whole text at once. */
export const write = (box: HTMLElement, value: string) =>
  fireEvent.change(box, { target: { value } })

/** What a merchant does to the box while its note is being added, and what must be left there once it is answered. */
export const WHILE_ADDING = [
  { what: 'left alone', typed: '  Rang her  ', then: (now: string) => now, left: '' },
  {
    what: 'typed on',
    typed: '  Rang her ',
    then: (now: string) => `${now}Back at 5`,
    left: 'Back at 5',
  },
  { what: 'rewritten', typed: 'Rang her', then: () => 'Emailed instead', left: 'Emailed instead' },
]

/**
 * Adds a note to `id` and holds its post, does one of `WHILE_ADDING` meanwhile, then lets the answer land and adds
 * whatever the box kept. Returns the box's text once answered and every note posted.
 */
export async function addWhile(
  store: NoteStore,
  id: string,
  { box, add }: { box: () => HTMLTextAreaElement; add: () => HTMLElement },
  { typed, then }: Pick<(typeof WHILE_ADDING)[number], 'typed' | 'then'>,
) {
  store.hold(id)
  write(box(), typed)
  fireEvent.click(add())
  await waitFor(() => {
    if (store.sent.length !== 1) throw new Error(`${store.sent.length} notes posted, not 1`)
  })
  write(box(), then(box().value))
  await answered(store, id)
  const left = box().value
  if (left.trim() !== '') {
    fireEvent.click(add())
    await answered(store, id, 2)
  }
  return { left, posted: store.sent.map((s) => s.body) }
}

/** Lets the held posts go and waits until `id` holds `count` notes and the page has taken the answers. */
export async function answered(store: NoteStore, id: string, count = 1) {
  await act(async () => {
    store.release()
  })
  await waitFor(() => {
    if (store.of(id).length < count) throw new Error(`${store.of(id).length} notes, not ${count}`)
  })
  await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)))
}
