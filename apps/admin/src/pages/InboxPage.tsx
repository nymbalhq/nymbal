import { useEffect, useRef, useState } from 'react'
import { useIsMutating } from '@tanstack/react-query'
import { Inbox } from 'lucide-react'
import type { ProposalView } from '@nymbalhq/types'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { EmptyState } from '@/components/common/EmptyState'
import { InsightBrief } from '@/components/insights/InsightBrief'
import { ProposalBulkDialog, resultText } from '@/components/proposals/ProposalBulkDialog'
import { ProposalCard } from '@/components/proposals/ProposalCard'
import { RejectProposalDialog } from '@/components/proposals/RejectProposalDialog'
import { useMe } from '@/hooks/useMe'
import {
  forgetLastRun,
  readLastRun,
  type ProposalBulkLastRun,
  type ProposalBulkVerb,
} from '@/hooks/useProposalBulk'
import {
  PROPOSAL_BULK_KEY,
  useImportCopyCount,
  useProposals,
  type ProposalTab,
} from '@/hooks/useProposals'
import { tid } from '@/lib/testid'

type InboxTab = ProposalTab | 'import'

const EMPTY: Record<'agents' | 'import', Record<ProposalTab, string>> = {
  agents: { pending: 'Nothing waiting', decided: 'Nothing decided yet' },
  import: { pending: 'No import copy waiting', decided: 'No import copy decided yet' },
}

/**
 * Agent proposals: writes an agent asked for, which run only once someone here approves them. The copy an import wrote
 * has a tab of its own, where it can be approved or rejected all at once.
 */
export function InboxPage() {
  const [tab, setTab] = useState<InboxTab>('pending')
  const [importStatus, setImportStatus] = useState<ProposalTab>('pending')
  const [rejecting, setRejecting] = useState<ProposalView | null>(null)
  const [bulkVerb, setBulkVerb] = useState<ProposalBulkVerb | null>(null)
  const [lastRun, setLastRun] = useState<ProposalBulkLastRun | null>(null)
  const opened = useRef<ProposalBulkVerb>('approve')
  const openers = useRef<Record<ProposalBulkVerb, HTMLButtonElement | null>>({
    approve: null,
    reject: null,
  })
  const importTab = useRef<HTMLButtonElement>(null)
  const { data: me } = useMe()
  const source = tab === 'import' ? 'import' : 'agents'
  const status = tab === 'import' ? importStatus : tab
  const { data, isLoading, isError, fetchNextPage, hasNextPage, isFetchingNextPage } = useProposals(
    status,
    source,
  )
  const { data: importWaiting } = useImportCopyCount()
  // The cards stay unmounted while a run decides many: each would read its own preview at every event.
  const bulkRunning = useIsMutating({ mutationKey: PROPOSAL_BULK_KEY }) > 0
  // A run whose result was never closed (the session was lost, or the page left): told once, here, and only to the
  // admin who ran it. Read again when a run this page did not show ends.
  const userId = me?.userId
  useEffect(() => {
    if (userId === undefined || bulkRunning || bulkVerb !== null) return
    const kept = readLastRun()
    if (kept === null) return
    forgetLastRun()
    if (kept.userId === userId) setLastRun(kept)
  }, [userId, bulkRunning, bulkVerb])
  const proposals = data?.pages.flatMap((page) => page.items) ?? []
  const canDecideAll = importWaiting !== undefined && importWaiting > 0 && !bulkRunning
  const openBulk = (verb: ProposalBulkVerb) => {
    opened.current = verb
    setBulkVerb(verb)
  }
  // Back to the button that opened the dialog, or to the tab when a run has left it disabled.
  const returnFocus = () => {
    const opener = openers.current[opened.current]
    if (opener !== null && !opener.disabled) opener.focus()
    else importTab.current?.focus()
  }

  return (
    <div className="min-w-0 space-y-4">
      <div>
        <h1 className="text-lg font-semibold text-zinc-900">Inbox</h1>
        <p className="text-sm text-zinc-500">
          Changes agents asked for. Nothing runs until you approve it, as you.
        </p>
      </div>

      <InsightBrief />

      {lastRun !== null && (
        <p
          role="status"
          data-testid={tid('inbox', 'last-run')}
          className="rounded-md border border-zinc-200 bg-zinc-50 px-3 py-2 text-sm text-zinc-700"
        >
          {resultText(lastRun)} The run ended when this page was left.
        </p>
      )}

      <Tabs value={tab} onValueChange={(value) => setTab(value as InboxTab)}>
        <TabsList className="h-auto max-w-full flex-wrap justify-start">
          <TabsTrigger value="pending" data-testid={tid('inbox', 'tab', 'pending')}>
            Pending
          </TabsTrigger>
          <TabsTrigger value="decided" data-testid={tid('inbox', 'tab', 'decided')}>
            Decided
          </TabsTrigger>
          <TabsTrigger ref={importTab} value="import" data-testid={tid('inbox', 'tab', 'import')}>
            Import copy{importWaiting !== undefined && ` (${importWaiting})`}
          </TabsTrigger>
        </TabsList>
      </Tabs>

      {tab === 'import' && (
        <div className="flex flex-wrap items-center gap-2">
          {importStatus === 'pending' && (
            <>
              <Button
                ref={(el) => {
                  openers.current.approve = el
                }}
                size="sm"
                onClick={() => openBulk('approve')}
                disabled={!canDecideAll}
                data-testid={tid('inbox', 'bulk', 'approve')}
              >
                Approve all{importWaiting ? ` ${importWaiting}` : ''}
              </Button>
              <Button
                ref={(el) => {
                  openers.current.reject = el
                }}
                size="sm"
                variant="outline"
                onClick={() => openBulk('reject')}
                disabled={!canDecideAll}
                data-testid={tid('inbox', 'bulk', 'reject')}
              >
                Reject all{importWaiting ? ` ${importWaiting}` : ''}
              </Button>
            </>
          )}
          <Button
            size="sm"
            variant="ghost"
            aria-pressed={importStatus === 'decided'}
            onClick={() => setImportStatus(importStatus === 'pending' ? 'decided' : 'pending')}
            disabled={bulkRunning}
            data-testid={tid('inbox', 'import', 'decided')}
          >
            {importStatus === 'pending' ? 'Show decided' : 'Show waiting'}
          </Button>
        </div>
      )}

      {bulkRunning ? (
        <p className="text-sm text-zinc-500">The cards come back when the run ends.</p>
      ) : isLoading ? (
        <div className="space-y-2">
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={i} className="h-28 w-full" />
          ))}
        </div>
      ) : isError ? (
        <EmptyState icon={<Inbox className="h-5 w-5" />} title="The inbox could not be loaded" />
      ) : proposals.length === 0 ? (
        <EmptyState
          icon={<Inbox className="h-5 w-5" />}
          title={EMPTY[source][status]}
          description={
            source === 'import'
              ? 'Copy an AI wrote during an import appears here until someone decides it.'
              : "An agent's change to the store appears here until someone decides it."
          }
        />
      ) : (
        <div className="space-y-3">
          {proposals.map((proposal) => (
            <ProposalCard
              key={proposal.id}
              proposal={proposal}
              me={me?.userId}
              onReject={setRejecting}
            />
          ))}
        </div>
      )}

      {hasNextPage && !bulkRunning && (
        <Button
          variant="outline"
          size="sm"
          onClick={() => void fetchNextPage()}
          disabled={isFetchingNextPage}
        >
          {isFetchingNextPage ? 'Loading…' : 'Load more'}
        </Button>
      )}

      <RejectProposalDialog proposal={rejecting} onClose={() => setRejecting(null)} />
      <ProposalBulkDialog
        verb={bulkVerb}
        onClose={() => setBulkVerb(null)}
        returnFocus={returnFocus}
      />
    </div>
  )
}

export const inboxHandle = {
  breadcrumb: () => 'Inbox',
}
