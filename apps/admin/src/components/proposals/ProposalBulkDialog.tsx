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
  useProposalBulk,
  type ProposalBulkOutcome,
  type ProposalBulkVerb,
} from '@/hooks/useProposalBulk'
import { tid } from '@/lib/testid'

const MAX_REASON = 500

function resultText(verb: ProposalBulkVerb, outcome: ProposalBulkOutcome): string {
  const { done, changed, decided, failed, notSent } = outcome
  return [
    `${verb === 'approve' ? 'Approved' : 'Rejected'} ${done.length}.`,
    changed.length > 0 &&
      `${changed.length} left: ${changed.length === 1 ? 'its' : 'their'} text changed after the copy was written.`,
    decided.length > 0 && `${decided.length} already decided.`,
    failed.length > 0 && `${failed.length} failed.`,
    // The store may have made the one in flight when the run stopped, and only the tab can say.
    notSent.length === 1 &&
      '1 not confirmed: the run stopped before the store said it was done. The tab shows whether it still waits.',
    notSent.length > 1 &&
      `${notSent.length} not confirmed: the run stopped before the store said they were done. The first may have been made; the tab shows which still wait.`,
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

interface ProposalBulkDialogProps {
  /** What the merchant chose to do with every import copy waiting, or null when the dialog is closed. */
  verb: ProposalBulkVerb | null
  onClose: () => void
}

/**
 * Approves or rejects every import copy waiting when it opens: their ids are read then, so a row that arrives later is
 * not in the run. While the run goes on, Stop or Escape ends it and leaves the dialog open on the result; leaving the
 * page ends it too.
 */
export function ProposalBulkDialog({ verb, onClose }: ProposalBulkDialogProps) {
  const bulk = useProposalBulk()
  const [rows, setRows] = useState<Map<string, ProposalTarget | undefined> | null>(null)
  const [readFailed, setReadFailed] = useState(false)
  const [reason, setReason] = useState('')
  const [started, setStarted] = useState(false)
  const [outcome, setOutcome] = useState<ProposalBulkOutcome | null>(null)
  const closeButton = useRef<HTMLButtonElement>(null)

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

  useEffect(() => {
    if (outcome !== null) closeButton.current?.focus()
  }, [outcome])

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
        else onClose()
      }}
    >
      <DialogContent
        className="max-h-[90vh] w-[calc(100%-2rem)] max-w-md overflow-y-auto sm:w-full"
        // A stray click beside the dialog must not stop a run of minutes.
        onPointerDownOutside={(event) => bulk.running && event.preventDefault()}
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
            request. Keep this page open until it ends: leaving it stops the run.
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
        {/* Only the start, a wait and the result are announced: the count would be read out at every row. */}
        <div role="status" aria-live="polite" className="text-sm text-zinc-700">
          {progress !== null &&
            (progress.waitSeconds !== null ? (
              <p>Waiting {progress.waitSeconds} s: the store is limiting requests.</p>
            ) : (
              <p className="sr-only">
                {approving ? 'Approving' : 'Rejecting'} {progress.total}…
              </p>
            ))}
          {verb !== null && outcome !== null && (
            <div data-testid={tid('inbox', 'bulk', 'result')} className="space-y-1">
              <p>{resultText(verb, outcome)}</p>
              {outcome.failed.length > 0 && (
                <ul className="max-h-40 space-y-0.5 overflow-y-auto text-xs break-words text-red-600">
                  {outcome.failed.map(({ id, message }) => (
                    <li key={id}>
                      <bdi>{nameOf(rows?.get(id))}</bdi>: <bdi>{message}</bdi>
                    </li>
                  ))}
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
                  variant="outline"
                  onClick={bulk.stop}
                  data-testid={tid('inbox', 'bulk', 'stop')}
                >
                  Stop
                </Button>
              ) : (
                <Button variant="outline" onClick={onClose}>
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
            <Button ref={closeButton} variant="outline" onClick={onClose}>
              Close
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
