import type { ReactNode } from 'react'
import { Link } from 'react-router'
import type { HeartbeatReport, HeartbeatRunRow, StoreNotificationRow } from '@nymbalhq/types'
import { Badge } from '@/components/ui/badge'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { formatDate } from '@/lib/dates'
import { tid } from '@/lib/testid'
import { checkLabel, deliveryWords, formatDuration, statusWords } from './words'
import { urlPath } from '@/lib/url-path'

/** Long unbroken text (a URL, an error) wraps inside its cell instead of widening the table. */
const WRAPS = 'min-w-48 [overflow-wrap:anywhere]'

function Card({
  testId,
  title,
  children,
}: {
  testId?: string
  title: string
  children: ReactNode
}) {
  return (
    <section
      data-testid={testId}
      className="min-w-0 space-y-3 rounded-lg border border-zinc-200 bg-white p-5"
    >
      <h2 className="text-sm font-semibold text-zinc-900">{title}</h2>
      {children}
    </section>
  )
}

function Status({ status }: { status: string }) {
  return (
    <Badge data-status={status} variant={status === 'ok' ? 'success' : 'destructive'}>
      {statusWords(status)}
    </Badge>
  )
}

export function HeartbeatOff() {
  return (
    <div
      role="status"
      data-testid={tid('heartbeat', 'off')}
      className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900"
    >
      <p className="font-medium">The heartbeat is off.</p>
      <p className="mt-1">
        To turn it on, set <code>features.heartbeat</code> to true and give{' '}
        <code>heartbeat.store</code> the email and address of its test order, restart the store, and
        schedule <code>nymbal heartbeat</code>. The docs explain each step under Deploying,
        “Heartbeat”.
      </p>
    </div>
  )
}

export function NoRunYet() {
  return (
    <div
      data-testid={tid('heartbeat', 'empty')}
      className="rounded-lg border border-zinc-200 bg-white p-4 text-sm text-zinc-700"
    >
      No run recorded yet. Each <code>nymbal heartbeat</code> run records its checks here.
    </div>
  )
}

export function NoChannel() {
  return (
    <div
      role="status"
      data-testid={tid('heartbeat', 'no-channel')}
      className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900"
    >
      Alerts are only written to the server log. Set <code>commerce.notifications</code> to be told.
    </div>
  )
}

export function CheckCards({ checks }: { checks: HeartbeatReport['checks'] }) {
  if (checks.length === 0) return null
  return (
    <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
      {checks.map(({ check, last, lastOkAt }) => (
        <section
          key={check}
          data-testid={tid('heartbeat', 'check', check)}
          className="min-w-0 space-y-2 rounded-lg border border-zinc-200 bg-white p-5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-zinc-900">{checkLabel(check)}</h2>
            <Status status={last.status} />
          </div>
          <p className="text-xs text-zinc-500">Last run {formatDate(last.startedAt)}</p>
          <p className="text-xs text-zinc-500">
            {lastOkAt === null ? 'Never passed' : `Last passed ${formatDate(lastOkAt)}`}
          </p>
        </section>
      ))}
    </div>
  )
}

export function RunsTable({ runs }: { runs: HeartbeatRunRow[] }) {
  return (
    <Card testId={tid('heartbeat', 'runs')} title="Runs">
      {runs.length === 0 ? (
        <p className="text-sm text-zinc-500">No runs.</p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Started</TableHead>
              <TableHead>Check</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Step</TableHead>
              <TableHead>Detail</TableHead>
              <TableHead>Order or payment</TableHead>
              <TableHead className="text-right">Took</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {runs.map((run) => (
              <TableRow key={run.id} data-testid={tid('heartbeat', 'run', run.id)}>
                <TableCell className="whitespace-nowrap">{formatDate(run.startedAt)}</TableCell>
                <TableCell className="whitespace-nowrap">{checkLabel(run.check)}</TableCell>
                <TableCell>
                  <Status status={run.status} />
                </TableCell>
                <TableCell>{run.step ?? ''}</TableCell>
                <TableCell className={WRAPS}>{run.detail}</TableCell>
                <TableCell className="whitespace-nowrap">
                  {run.orderNumber !== undefined && (
                    <Link
                      to={urlPath`/orders/${run.orderNumber}`}
                      data-testid={tid('heartbeat', 'run', run.id, 'order')}
                      className="text-blue-600 hover:underline"
                    >
                      {run.orderNumber}
                    </Link>
                  )}
                  {run.orderNumber !== undefined && run.paymentId !== undefined && ' '}
                  {run.paymentId !== undefined && <span>{run.paymentId}</span>}
                </TableCell>
                <TableCell className="whitespace-nowrap text-right">
                  {formatDuration(run.durationMs)}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </Card>
  )
}

export function NotificationsTable({ notifications }: { notifications: StoreNotificationRow[] }) {
  return (
    <Card testId={tid('heartbeat', 'notifications')} title="Notifications">
      {notifications.length === 0 ? (
        <p className="text-sm text-zinc-500">The store has raised no notification.</p>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Occurred</TableHead>
              <TableHead>Key</TableHead>
              <TableHead>State</TableHead>
              <TableHead>Severity</TableHead>
              <TableHead>Title</TableHead>
              <TableHead>Delivery</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {notifications.map((row) => (
              <TableRow key={row.id}>
                <TableCell className="whitespace-nowrap">{formatDate(row.occurredAt)}</TableCell>
                <TableCell className="whitespace-nowrap">{row.key}</TableCell>
                <TableCell>{row.state}</TableCell>
                <TableCell>{row.severity}</TableCell>
                <TableCell className={WRAPS}>{row.title}</TableCell>
                <TableCell className={WRAPS}>{deliveryWords(row)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </Card>
  )
}
