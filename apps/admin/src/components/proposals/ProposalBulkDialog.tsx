import { useEffect, useRef, useState } from 'react'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import type { ProposalTarget } from '@nymbalhq/types'
import { pendingImportCopy } from '@/hooks/useProposals'
import {
  forgetLastRun,
  lastRunOf,
  useProposalBulk,
  type ProposalBulkLastRun,
  type ProposalBulkOutcome,
  type ProposalBulkVerb,
} from '@/hooks/useProposalBulk'
import { tid } from '@/lib/testid'

const MAX_REASON = 500

/** What a run came to, in one sentence: the dialog's result, and the Inbox's for a run whose page was left. */
export function resultText(run: ProposalBulkLastRun): string {
  const { verb, done, changed, decided, failed, notSent } = run
  return [
    `${verb === 'approve' ? 'Approved' : 'Rejected'} ${done}.`,
    changed > 0 &&
      `${changed} left: ${changed === 1 ? 'its' : 'their'} text changed after the copy was written.`,
    decided > 0 && `${decided} already decided.`,
    failed > 0 && `${failed} failed.`,
    // The store may have made the one in flight when the run stopped, and only the tab can say.
    notSent === 1 &&
      '1 not confirmed: the run stopped before the store said it was done. The tab shows whether it still waits.',
    notSent > 1 &&
      `${notSent} not confirmed: the run stopped before the store said they were done. The first may have been made; the tab shows which still wait.`,
  ]
    .filter(Boolean)
    .join(' ')
}

/** What a failed row is called: its record by name, never the request's id. */
function nameOf(target: ProposalTarget | undefined): string {
  if (target === undefined) return 'A request'
  if (target.state === 'gone') return `A ${target.kind} no longer in the store`
  return target.label ?? `A ${target.kind}`
}

/** The store's message after the name, but not for a record that is gone: that message names its id. */
function failureText(
  target: ProposalTarget | undefined,
  failure: ProposalBulkOutcome['failed'][number],
): string | null {
  if (!failure.gone) return failure.message
  return target?.state === 'gone' ? null : 'no longer in the store'
}

/** The wait the store asked for, counted down each second from its start. */
function WaitCountdown({ seconds }: { seconds: number }) {
  const [left, setLeft] = useState(seconds)
  useEffect(() => {
    const timer = setInterval(() => setLeft((s) => Math.max(1, s - 1)), 1000)
    return () => clearInterval(timer)
  }, [])
  return (
    <p data-testid={tid('inbox', 'bulk', 'wait')} className="text-sm text-zinc-700">
      Waiting {left} s: the store is limiting requests.
    </p>
  )
}

interface ProposalBulkDialogProps {
  /** What the merchant chose to do with every import copy waiting, or null when the dialog is closed. */
  verb: ProposalBulkVerb | null
  onClose: () => void
  /** Where focus goes once the dialog has closed: it was opened from state, so Radix has no trigger to return to. */
  returnFocus: () => void
}

/**
 * Approves or rejects every import copy waiting when it opens: their ids are read then, so a row that arrives later is
 * not in the run. While the run goes on, Stop or Escape ends it and leaves the dialog open on the result; leaving the
 * page ends it too.
 */
export function ProposalBulkDialog({ verb, onClose, returnFocus }: ProposalBulkDialogProps) {
  const bulk = useProposalBulk()
  const [rows, setRows] = useState<Map<string, ProposalTarget | undefined> | null>(null)
  const [readFailed, setReadFailed] = useState(false)
  const [reason, setReason] = useState('')
  const [started, setStarted] = useState(false)
  const [outcome, setOutcome] = useState<ProposalBulkOutcome | null>(null)
  const closeButton = useRef<HTMLButtonElement>(null)
  const stopButton = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (verb === null) return
    let current = true
    setRows(null)
    setReadFailed(false)
    setReason('')
    setStarted(false)
    setOutcome(null)
    pendingImportCopy().then(
      (read) => current && setRows(new Map(read.map(({ id, target }) => [id, target]))),
      () => current && setReadFailed(true),
    )
    return () => {
      current = false
    }
  }, [verb])

  // Confirm is disabled as the run starts, and a browser drops the focus of a disabled button to the page.
  useEffect(() => {
    if (bulk.running) stopButton.current?.focus()
  }, [bulk.running])

  useEffect(() => {
    if (outcome !== null) closeButton.current?.focus()
  }, [outcome])

  // The merchant has read the result, so the Inbox need not tell it again.
  const close = () => {
    if (outcome !== null) forgetLastRun()
    onClose()
  }

  const confirm = () => {
    if (verb === null || rows === null || started) return
    setStarted(true)
    void bulk
      .run(verb, [...rows.keys()], verb === 'reject' ? reason.trim() : undefined)
      .then((settled) => setOutcome(settled))
  }

  const count = rows?.size
  const approving = verb === 'approve'
  const { progress } = bulk
  const one = count === 1

  return (
    <Dialog
      open={verb !== null}
      onOpenChange={(open) => {
        if (open) return
        if (bulk.running) bulk.stop()
        else close()
      }}
    >
      <DialogContent
        className="max-h-[90vh] w-[calc(100%-2rem)] max-w-md overflow-y-auto sm:w-full"
        // A stray click beside the dialog must not stop a run of minutes.
        onPointerDownOutside={(event) => bulk.running && event.preventDefault()}
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          returnFocus()
        }}
      >
        <DialogHeader>
          <DialogTitle>
            {approving ? 'Approve all' : 'Reject all'} {count ?? 'import copy'}
          </DialogTitle>
          <DialogDescription>
            {count === undefined
              ? readFailed
                ? 'The waiting copy could not be read. Close this and try again.'
                : 'Reading the copy waiting…'
              : approving
                ? `${one ? 'This product has' : `Each of these ${count} products has`} its description, short description, SEO title and SEO description replaced by the copy proposed for it. A product whose text changed after the copy was written is left for you.`
                : one
                  ? 'The copy proposed for this product is rejected, and the product keeps its text. The import does not write copy for it again.'
                  : `The copy proposed for each of these ${count} products is rejected, and the products keep their text. The import does not write copy for them again.`}
          </DialogDescription>
        </DialogHeader>
        {count !== undefined && (
          <p className="text-sm text-zinc-600">
            Only the rows waiting in the Import copy tab when this opened are touched, and no other
            proposal. Keep this page open until it ends: leaving it stops the run.
          </p>
        )}
        {!approving && outcome === null && (
          <div className="space-y-1.5">
            <Label htmlFor="proposal-bulk-reason">Reason (optional)</Label>
            <Textarea
              id="proposal-bulk-reason"
              value={reason}
              maxLength={MAX_REASON}
              disabled={started}
              onChange={(e) => setReason(e.target.value)}
            />
          </div>
        )}
        {progress !== null && (
          <p data-testid={tid('inbox', 'bulk', 'progress')} className="text-sm text-zinc-700">
            {progress.sent} of {progress.total}
          </p>
        )}
        {progress?.waitSeconds != null && (
          <WaitCountdown key={progress.waits} seconds={progress.waitSeconds} />
        )}
        {/* Only the start, a wait and the result are announced: the count would be read out at every row. */}
        <div role="status" aria-live="polite" className="text-sm text-zinc-700">
          {progress !== null &&
            (progress.waitSeconds !== null ? (
              <p className="sr-only">
                Waiting {progress.waitSeconds} s: the store is limiting requests.
              </p>
            ) : (
              <p className="sr-only">
                {approving ? 'Approving' : 'Rejecting'} {progress.total}…
              </p>
            ))}
          {verb !== null && outcome !== null && (
            <div data-testid={tid('inbox', 'bulk', 'result')} className="space-y-1">
              <p>{resultText(lastRunOf(verb, outcome))}</p>
              {outcome.failed.length > 0 && (
                <ul className="max-h-40 space-y-0.5 overflow-y-auto text-xs break-words text-red-600">
                  {outcome.failed.map((failure) => {
                    const target = rows?.get(failure.id)
                    const text = failureText(target, failure)
                    return (
                      <li key={failure.id}>
                        <bdi>{nameOf(target)}</bdi>
                        {text !== null && (
                          <>
                            : <bdi>{text}</bdi>
                          </>
                        )}
                      </li>
                    )
                  })}
                </ul>
              )}
            </div>
          )}
        </div>
        <DialogFooter className="gap-2 sm:gap-0">
          {outcome === null ? (
            <>
              {bulk.running ? (
                <Button
                  ref={stopButton}
                  variant="outline"
                  onClick={bulk.stop}
                  data-testid={tid('inbox', 'bulk', 'stop')}
                >
                  Stop
                </Button>
              ) : (
                <Button variant="outline" onClick={close}>
                  Cancel
                </Button>
              )}
              <Button
                variant={approving ? 'default' : 'destructive'}
                onClick={confirm}
                disabled={count === undefined || count === 0 || started}
                data-testid={tid('inbox', 'bulk', 'confirm')}
              >
                {started
                  ? approving
                    ? 'Approving…'
                    : 'Rejecting…'
                  : `${approving ? 'Approve' : 'Reject'} ${count ?? ''}`.trim()}
              </Button>
            </>
          ) : (
            <Button ref={closeButton} variant="outline" onClick={close}>
              Close
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
