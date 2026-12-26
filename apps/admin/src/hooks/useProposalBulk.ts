import { useCallback, useEffect, useRef, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import type { ProposalView } from '@nymbalhq/types'
import { api, ApiError, newIdempotencyKey } from '@/lib/api'
import { ME_KEY } from '@/hooks/useMe'
import { PROPOSAL_BULK_KEY } from '@/hooks/useProposals'
import { urlPath } from '@/lib/url-path'
import type { AdminMe } from '@/types'

export type ProposalBulkVerb = 'approve' | 'reject'

/** What became of each id given, every id in exactly one list. */
export interface ProposalBulkOutcome {
  done: string[]
  /** Refused because the product's text changed after the copy was written; still waiting. */
  changed: string[]
  /** Already decided by someone else. */
  decided: string[]
  /** `gone`: the store answered that the record is not there (`not_found`), in a message that names its id. */
  failed: Array<{ id: string; message: string; gone?: true }>
  /** Not confirmed because the run ended there: the first may have been applied, the rest were not sent. */
  notSent: string[]
}

export interface ProposalBulkProgress {
  /** How many ids have had their answer. */
  sent: number
  total: number
  /** The store is limiting requests and the run waits so many seconds; null when it does not wait. */
  waitSeconds: number | null
  /** How many waits the run has begun, so that each wait counts down from its own start. */
  waits: number
}

/**
 * The verb of a run and how many ids went each way, kept for the tab from its start until its result is closed: while
 * it goes, those not yet answered are `notSent`.
 */
export interface ProposalBulkLastRun {
  verb: ProposalBulkVerb
  /** The admin who ran it, the only one told of it: the next sign-in in this tab may be somebody else's. */
  userId?: string | undefined
  done: number
  changed: number
  decided: number
  failed: number
  notSent: number
}

const LAST_RUN_KEY = 'nymbal.admin.import-copy.last-run'

export function lastRunOf(
  verb: ProposalBulkVerb,
  outcome: ProposalBulkOutcome,
): ProposalBulkLastRun {
  return {
    verb,
    done: outcome.done.length,
    changed: outcome.changed.length,
    decided: outcome.decided.length,
    failed: outcome.failed.length,
    notSent: outcome.notSent.length,
  }
}

/** The run whose result no one closed, as the hook kept it; null when there is none. */
export function readLastRun(): ProposalBulkLastRun | null {
  const text = sessionStorage.getItem(LAST_RUN_KEY)
  return text === null ? null : (JSON.parse(text) as ProposalBulkLastRun)
}

export function forgetLastRun(): void {
  sessionStorage.removeItem(LAST_RUN_KEY)
}

/** So many 429s in a row for one id end the run. */
const LIMITS_IN_A_ROW = 5
/** The wait after a 429 that names none. */
const DEFAULT_WAIT_SECONDS = 10
/** The least wait after a 429: one that asks for none, or names a time gone by, would send at once. */
const MIN_WAIT_SECONDS = 1
/** A longer wait ends the run instead: no one keeps a page open that long, and the merchant can press again later. */
const MAX_WAIT_SECONDS = 120

type Answer =
  | { kind: 'done' | 'changed' | 'decided' | 'stop' }
  | { kind: 'failed'; message: string; gone?: true }
  | { kind: 'limited'; waitSeconds: number }

async function decide(
  verb: ProposalBulkVerb,
  id: string,
  reason: string | undefined,
  idempotencyKey: string,
): Promise<Answer> {
  const body =
    verb === 'approve'
      ? { unchanged: true }
      : reason !== undefined && reason !== ''
        ? { reason }
        : {}
  try {
    const row = await api.post<ProposalView>(urlPath`/api/admin/proposals/${id}/${verb}`, body, {
      idempotencyKey,
    })
    return row.status === 'failed'
      ? {
          kind: 'failed',
          message: row.outcome?.message ?? 'The change could not be made.',
          ...(row.outcome?.code === 'not_found' && { gone: true as const }),
        }
      : { kind: 'done' }
  } catch (err) {
    // No answer, or one that is not the API's: nothing says the next request would fare better.
    if (!(err instanceof ApiError)) return { kind: 'stop' }
    if (err.status === 429) {
      return {
        kind: 'limited',
        waitSeconds: Math.max(MIN_WAIT_SECONDS, err.retryAfter ?? DEFAULT_WAIT_SECONDS),
      }
    }
    if (err.status >= 500 || err.status === 401 || err.status === 403) return { kind: 'stop' }
    if (err.code === 'proposal.text_changed') return { kind: 'changed' }
    if (err.code === 'proposal.decided') return { kind: 'decided' }
    return { kind: 'failed', message: err.message }
  }
}

/** Resolves when the time is up or the run is stopped, whichever comes first. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    signal.addEventListener('abort', done)
  })
}

/**
 * Approves or rejects many proposals from the browser, one request at a time so that a shopper's request never waits
 * behind more than one, each id under its own idempotency key. A refusal is counted and the run goes on; a limit is
 * waited out and the same id sent again, unless the store asks for more than two minutes; a server that is gone, or a
 * session that is, ends the run. Leaving the page, or `stop()`, ends it after the request in flight and cuts a wait short.
 * A run keeps its counts in `sessionStorage`, after each answer, until its result is closed, so a page left in the middle
 * (a lost session, another page, a reload) can still tell the merchant how it went.
 */
export function useProposalBulk() {
  const queryClient = useQueryClient()
  const [progress, setProgress] = useState<ProposalBulkProgress | null>(null)
  // Set in the call itself: a second call in the same tick would still read React state as idle.
  const inFlight = useRef<Promise<ProposalBulkOutcome> | null>(null)
  const mounted = useRef(true)
  // The run outlives the component in the mutation cache: leaving the page must end it, a wait included.
  const stopper = useRef<AbortController | null>(null)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      stopper.current?.abort()
    }
  }, [])

  const mutation = useMutation({
    mutationKey: PROPOSAL_BULK_KEY,
    mutationFn: async ({
      verb,
      ids,
      reason,
    }: {
      verb: ProposalBulkVerb
      ids: readonly string[]
      reason?: string | undefined
    }): Promise<ProposalBulkOutcome> => {
      const outcome: ProposalBulkOutcome = {
        done: [],
        changed: [],
        decided: [],
        failed: [],
        notSent: [],
      }
      const total = ids.length
      // Read now: a lost session clears the cache before the run ends.
      const userId = queryClient.getQueryData<AdminMe>(ME_KEY)?.userId
      // Kept as it goes, so a page that is reloaded or left still has the counts so far.
      const keep = (unanswered: readonly string[]) =>
        sessionStorage.setItem(
          LAST_RUN_KEY,
          JSON.stringify({ ...lastRunOf(verb, { ...outcome, notSent: [...unanswered] }), userId }),
        )
      keep(ids)
      const controller = new AbortController()
      stopper.current = controller
      if (!mounted.current) controller.abort()
      const { signal } = controller
      let waits = 0
      setProgress({ sent: 0, total, waitSeconds: null, waits })
      for (const [index, id] of ids.entries()) {
        if (signal.aborted) {
          outcome.notSent = ids.slice(index)
          break
        }
        const key = newIdempotencyKey()
        let answer = await decide(verb, id, reason, key)
        let limits = 0
        while (
          answer.kind === 'limited' &&
          answer.waitSeconds <= MAX_WAIT_SECONDS &&
          (limits += 1) < LIMITS_IN_A_ROW &&
          !signal.aborted
        ) {
          waits += 1
          setProgress({ sent: index, total, waitSeconds: answer.waitSeconds, waits })
          await sleep(answer.waitSeconds * 1000, signal)
          if (signal.aborted) break
          setProgress({ sent: index, total, waitSeconds: null, waits })
          answer = await decide(verb, id, reason, key)
        }
        if (answer.kind === 'limited' || answer.kind === 'stop') {
          outcome.notSent = ids.slice(index)
          break
        }
        if (answer.kind === 'failed') {
          const { message, gone } = answer
          outcome.failed.push({ id, message, ...(gone && { gone }) })
        } else outcome[answer.kind].push(id)
        keep(ids.slice(index + 1))
        setProgress({ sent: index + 1, total, waitSeconds: null, waits })
      }
      keep(outcome.notSent)
      // Read once, now the run is over: during it the live events read nothing.
      await queryClient.invalidateQueries({ queryKey: ['proposals'] })
      setProgress(null)
      return outcome
    },
  })
  const { mutateAsync } = mutation

  const run = useCallback(
    (verb: ProposalBulkVerb, ids: readonly string[], reason?: string) => {
      inFlight.current ??= mutateAsync({ verb, ids, reason }).finally(() => {
        inFlight.current = null
      })
      return inFlight.current
    },
    [mutateAsync],
  )

  /** Ends the run after the request in flight, a wait at once; what was not confirmed is `notSent`. */
  const stop = useCallback(() => stopper.current?.abort(), [])

  return { run, stop, running: mutation.isPending, progress }
}
