import type { HeartbeatRun, StoreStep } from '@nymbalhq/types'

export type { StoreStep }

/** What one check of a heartbeat run found: the type the store records. */
export type HeartbeatResult = HeartbeatRun

/** Starts timing a check; the function it returns builds the check's result. */
export function timed(check: HeartbeatResult['check']) {
  const started = new Date()
  return (
    status: HeartbeatResult['status'],
    detail: string,
    extra: Partial<
      Pick<HeartbeatResult, 'step' | 'orderNumber' | 'paymentId' | 'refund' | 'unsettled'>
    > = {},
  ): HeartbeatResult => ({
    check,
    status,
    detail,
    startedAt: started.toISOString(),
    durationMs: Date.now() - started.getTime(),
    ...extra,
  })
}
