import type { ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { useIntentWrites } from './useIntentWrites'

// Promotions and categories save through this hook: one command per intent at a time, each under its own key, the row
// held until the list has been read again.

const LIST = ['promotions', 'list']
const REFRESH = [['promotions']] as const

/** The hook over a cached list whose freshness is recorded, and writes the test settles by hand. */
function setup() {
  const queryClient = new QueryClient()
  queryClient.setQueryData(LIST, [])
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  const { result } = renderHook(() => useIntentWrites(REFRESH), { wrapper })
  const sent: Array<{ key: string; answer: (v: string) => void; refuse: (e: Error) => void }> = []
  const write = (key: string) =>
    new Promise<string>((answer, refuse) => sent.push({ key, answer, refuse }))
  return {
    sent,
    pending: () => [...result.current.pending],
    stale: () => queryClient.getQueryState(LIST)?.isInvalidated,
    run: (intent: string) => {
      let answer: Promise<string> | null = null
      act(() => {
        answer = result.current.run(intent, write)
      })
      return answer as Promise<string> | null
    },
  }
}

describe('useIntentWrites', () => {
  // Kills: a double click that sends a second save; one row's save holding, or lending its key to, another row's.
  it('an intent still open sends nothing more, while another intent sends under a key of its own', async () => {
    const hook = setup()
    const first = hook.run('a')
    const again = hook.run('a')
    const other = hook.run('b')

    expect(again).toBeNull()
    expect(hook.sent).toHaveLength(2)
    expect(hook.sent[0]!.key).not.toBe(hook.sent[1]!.key)
    expect(hook.pending()).toEqual(['a', 'b'])

    await act(async () => {
      hook.sent[0]!.answer('saved a')
      await first
    })
    expect(await first).toBe('saved a')
    expect(hook.pending()).toEqual(['b'])
    hook.sent[1]!.answer('saved b')
    await act(async () => void (await other))
  })

  // Kills: a refused save that leaves its row held, so the merchant cannot save again; a retry under the refused
  // save's key, which the server answers with the refusal; a refusal swallowed; the list left showing old values.
  it('a refused save rejects, marks the list stale and frees the row, whose next save has a new key', async () => {
    const hook = setup()
    const refused = hook.run('a')!
    const staleBefore = hook.stale()
    await act(async () => {
      hook.sent[0]!.refuse(new Error('code taken'))
      await refused.catch(() => undefined)
    })

    await expect(refused).rejects.toThrow('code taken')
    expect([staleBefore, hook.stale()]).toEqual([false, true])
    expect(hook.pending()).toEqual([])
    const retry = hook.run('a')
    expect(hook.sent).toHaveLength(2)
    expect(hook.sent[1]!.key).not.toBe(hook.sent[0]!.key)
    hook.sent[1]!.answer('saved')
    await act(async () => void (await retry))
  })
})
