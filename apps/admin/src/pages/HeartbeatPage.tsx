import { RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import {
  CheckCards,
  HeartbeatOff,
  NoChannel,
  NoRunYet,
  NotificationsTable,
  RunsTable,
} from '@/components/heartbeat/HeartbeatSections'
import { TestNotification } from '@/components/heartbeat/TestNotification'
import { useHeartbeat } from '@/hooks/useHeartbeat'
import { tid } from '@/lib/testid'

export function HeartbeatPage() {
  const heartbeat = useHeartbeat()

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold text-zinc-900">Heartbeat</h1>
          <p className="text-sm text-zinc-500">
            What the store’s checks found, and whether its alerts reached you.
          </p>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={heartbeat.isFetching}
          data-testid={tid('heartbeat', 'refresh')}
          onClick={() => void heartbeat.refetch()}
        >
          <RefreshCw className="mr-1.5 h-4 w-4" />
          Refresh
        </Button>
      </div>

      <HeartbeatBody heartbeat={heartbeat} />
      <TestNotification />
    </div>
  )
}

function HeartbeatBody({ heartbeat }: { heartbeat: ReturnType<typeof useHeartbeat> }) {
  if (heartbeat.error !== null) {
    return (
      <div
        role="alert"
        data-testid={tid('heartbeat', 'error')}
        className="rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-800"
      >
        {heartbeat.error.message}
      </div>
    )
  }
  const report = heartbeat.data
  if (report === undefined) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-64 w-full" />
      </div>
    )
  }

  return (
    <div className="space-y-4">
      {!report.enabled && <HeartbeatOff />}
      {report.channels.provider === 'native' && report.channels.email.length === 0 && <NoChannel />}
      {report.enabled && report.runs.length === 0 && <NoRunYet />}
      <CheckCards checks={report.checks} />
      <RunsTable runs={report.runs} />
      <NotificationsTable notifications={report.notifications} />
    </div>
  )
}

export const heartbeatHandle = { breadcrumb: () => 'Heartbeat' }
