import {
  PREVIEWED_COMMANDS,
  type ProposalChange,
  type ProposalFact,
  type ProposalTarget,
  type ProposalView,
} from '@nymbalhq/types'
import { IMPORT_PROPOSER, useProposal } from '@/hooks/useProposals'
import { formatMoney } from '@/lib/money'
import { tid } from '@/lib/testid'

/** A text value is cut here on the card; the arguments below still hold it whole. */
const TEXT_LIMIT = 120

function shown(
  value: string | number | null,
  kind: ProposalChange['kind'],
  currency: string,
  whole: boolean,
) {
  if (value === null) return 'none'
  if (kind === 'money' && typeof value === 'number') return formatMoney(value, currency)
  const text = String(value)
  return !whole && text.length > TEXT_LIMIT ? `${text.slice(0, TEXT_LIMIT)}…` : text
}

function changeText(change: ProposalChange, currency: string, whole: boolean): string {
  const { label, kind, current, proposed } = change
  if (kind === 'collection') {
    return `${label}: ${current ?? 0} → ${proposed ?? 0} items${change.changed === true ? ', changed' : ''}`
  }
  return `${label}: ${shown(current, kind, currency, whole)} → ${shown(proposed, kind, currency, whole)}`
}

type Scope = 'inbox' | 'assistant'

// Text from outside the admin (an agent's id, a shopper's name, a review) sits in <bdi>, so a right-to-left run or a
// direction control in it cannot reorder the words around it.

function factText({ label, kind, value }: ProposalFact, currency: string | undefined) {
  const money = kind === 'money' && typeof value === 'number' && currency !== undefined
  return (
    <>
      {label}: <bdi>{money ? formatMoney(value, currency) : value}</bdi>
    </>
  )
}

function targetText(target: ProposalTarget) {
  if (target.state === 'gone') {
    return (
      <>
        No longer in the store: {target.kind} <bdi>{target.id}</bdi>
      </>
    )
  }
  if (target.state === 'new') {
    return (
      <>
        New product: <bdi>{target.label}</bdi>
      </>
    )
  }
  if (target.kind === 'customer') {
    return (
      <>
        <bdi>{`${target.firstName ?? ''} ${target.lastName ?? ''}`.trim()}</bdi> (
        <bdi>{target.email ?? ''}</bdi>)
      </>
    )
  }
  return <bdi>{target.label ?? target.id}</bdi>
}

/**
 * What a request does, in words, and the record it acts on as the store held it when the proposal was read, with a few
 * facts to recognise it by; then the command's name, small. A request the store does not describe is headed by the
 * command's name.
 */
export function ProposalHeading({ proposal, scope }: { proposal: ProposalView; scope: Scope }) {
  const { action, target, id } = proposal
  const facts = target === undefined || target.state === 'gone' ? [] : target.facts
  const currency = target?.state === 'found' ? target.currency : undefined
  const command = (
    <p
      className={
        action === undefined
          ? 'font-mono text-sm font-semibold break-all text-zinc-900'
          : 'font-mono text-xs break-all text-zinc-500'
      }
    >
      {proposal.command}
    </p>
  )
  return (
    <div className="min-w-0 space-y-0.5">
      {action === undefined ? (
        command
      ) : (
        <p
          className="text-sm font-semibold break-words text-zinc-900"
          data-testid={tid(scope, 'action', id)}
        >
          {action}
        </p>
      )}
      {target !== undefined && (
        <p
          className="text-sm text-zinc-800 [overflow-wrap:anywhere]"
          data-testid={tid(scope, 'target', id)}
        >
          {targetText(target)}
        </p>
      )}
      {facts.length > 0 && (
        <ul className="flex flex-wrap gap-x-1 text-xs text-zinc-600 [overflow-wrap:anywhere] whitespace-pre-line">
          {facts.map((fact, i) => (
            <li key={i} data-testid={tid(scope, 'fact', id)}>
              {i > 0 && <span aria-hidden="true">· </span>}
              {factText(fact, currency)}
            </li>
          ))}
        </ul>
      )}
      {target?.state === 'gone' && proposal.status === 'pending' && (
        <p className="text-xs text-red-600">Approving this will fail. Reject it.</p>
      )}
      {action !== undefined && command}
    </div>
  )
}

/**
 * Each value a pending write changes, now beside proposed, read from the proposal's own route when the card is shown. A
 * proposal of a command with no preview reads nothing and shows nothing.
 */
export function ProposalChanges({ proposal, scope }: { proposal: ProposalView; scope: Scope }) {
  const previewed = proposal.status === 'pending' && PREVIEWED_COMMANDS.includes(proposal.command)
  const { data } = useProposal(proposal.id, previewed)
  const preview = previewed ? data?.preview : undefined
  if (preview === undefined || preview.changes.length === 0) return null
  const { changes, currency } = preview
  // Approving an import's copy replaces the product's text: the merchant reads both whole.
  const whole = proposal.proposer.userId === IMPORT_PROPOSER
  return (
    <ul className="space-y-0.5 text-xs break-words text-zinc-700">
      {changes.map((change, i) => (
        <li key={i} data-testid={tid(scope, 'change', proposal.id)}>
          {changeText(change, currency, whole)}
        </li>
      ))}
    </ul>
  )
}
