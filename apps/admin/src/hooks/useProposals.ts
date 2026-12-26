import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { ProposalPage, ProposalTarget, ProposalView } from '@nymbalhq/types'
import { api } from '@/lib/api'
import { useIntentKey } from '@/hooks/useIntentKey'
import { urlPath } from '@/lib/url-path'

export type ProposalTab = 'pending' | 'decided'

/** Agents' proposals, or the copy an import wrote, which waits in a tab of its own. */
export type ProposalSource = 'agents' | 'import'

/** The proposer of the copy an import wrote. */
export const IMPORT_PROPOSER = 'role:import'

/** The key of a run deciding many proposals: while it is pending the live events read no proposal. */
export const PROPOSAL_BULK_KEY = ['proposals', 'bulk']

const PAGE = 50
/** The most the server answers in one page. */
const ID_PAGE = 200

const IMPORT_COPY_PATH = '/api/admin/import-copy'

/** Proposals newest first, a page at a time: the pending ones, or the decided ones. */
export function useProposals(status: ProposalTab, source: ProposalSource = 'agents') {
  return useInfiniteQuery({
    queryKey: source === 'agents' ? ['proposals', 'list', status] : ['proposals', 'import', status],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) =>
      api.get<ProposalPage>(source === 'agents' ? '/api/admin/proposals' : IMPORT_COPY_PATH, {
        status,
        limit: PAGE,
        cursor: pageParam,
      }),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  })
}

/** How many of an import's copies wait for a decision. */
export function useImportCopyCount() {
  return useQuery({
    queryKey: ['proposals', 'import', 'count'],
    queryFn: async () =>
      (await api.get<ProposalPage>(IMPORT_COPY_PATH, { status: 'pending', limit: 1 })).pending,
  })
}

export interface ImportCopyRow {
  id: string
  target: ProposalTarget | undefined
}

/** Every import copy waiting now, by id and the product it is for, read through every page. */
export async function pendingImportCopy(): Promise<ImportCopyRow[]> {
  const rows: ImportCopyRow[] = []
  let cursor: string | undefined
  do {
    const page = await api.get<ProposalPage>(IMPORT_COPY_PATH, {
      status: 'pending',
      limit: ID_PAGE,
      cursor,
    })
    rows.push(...page.items.map(({ id, target }) => ({ id, target })))
    cursor = page.nextCursor ?? undefined
  } while (cursor !== undefined)
  return rows
}

/** One proposal as its own read answers it: a pending write of a previewed command with what it would change. */
export function useProposal(id: string, enabled: boolean) {
  return useQuery({
    queryKey: ['proposals', 'one', id],
    queryFn: () => api.get<ProposalView>(urlPath`/api/admin/proposals/${id}`),
    enabled,
  })
}

/** How many proposals wait for a decision. */
export function usePendingProposalCount() {
  return useQuery({
    queryKey: ['proposals', 'count'],
    queryFn: async () =>
      (await api.get<ProposalPage>('/api/admin/proposals', { status: 'pending', limit: 1 }))
        .pending,
  })
}

/** Approves one proposal; its key is this intent's, so a second click before the re-render is the same approval. */
export function useApproveProposal() {
  const queryClient = useQueryClient()
  const [idempotencyKey, renewKey] = useIntentKey()
  return useMutation({
    mutationFn: (id: string) =>
      api.post<ProposalView>(urlPath`/api/admin/proposals/${id}/approve`, undefined, {
        idempotencyKey,
      }),
    onSettled: () => {
      renewKey()
      void queryClient.invalidateQueries({ queryKey: ['proposals'] })
    },
  })
}

export function useRejectProposal() {
  const queryClient = useQueryClient()
  const [idempotencyKey, renewKey] = useIntentKey()
  return useMutation({
    mutationFn: ({ id, reason }: { id: string; reason: string }) =>
      api.post<ProposalView>(
        urlPath`/api/admin/proposals/${id}/reject`,
        reason === '' ? {} : { reason },
        { idempotencyKey },
      ),
    onSettled: () => {
      renewKey()
      void queryClient.invalidateQueries({ queryKey: ['proposals'] })
    },
  })
}
