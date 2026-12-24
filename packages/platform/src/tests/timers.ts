import { vi } from 'vitest'

/**
 * Runs `call` and lists the delays above 0 ms that anything in the process gave `setTimeout` until it settled. A wait
 * shows as the delay it asked for, which a busy machine does not change.
 */
export async function timersDuring<T>(
  call: () => Promise<T>,
): Promise<{ result: T; delays: number[] }> {
  const spy = vi.spyOn(globalThis, 'setTimeout')
  try {
    const result = await call()
    return {
      result,
      delays: spy.mock.calls.map(([, ms]) => Number(ms ?? 0)).filter((ms) => ms > 0),
    }
  } finally {
    spy.mockRestore()
  }
}
