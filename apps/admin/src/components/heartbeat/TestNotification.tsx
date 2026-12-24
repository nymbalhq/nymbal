import type { NotificationTestChannel } from '@nymbalhq/types'
import { Button } from '@/components/ui/button'
import { useTestNotification } from '@/hooks/useHeartbeat'
import { refusalOf } from '@/lib/api'
import { tid } from '@/lib/testid'
import { LOGGED_ONLY } from './words'

function outcome(channel: NotificationTestChannel): string {
  if (!channel.delivered)
    return `Failed${channel.detail === undefined ? '' : `: ${channel.detail}`}`
  return channel.channel === 'native' ? LOGGED_ONLY : 'Delivered'
}

/** The test button, and how each channel took the last test it sent. */
export function TestNotification() {
  const test = useTestNotification()

  return (
    <section className="min-w-0 space-y-3 rounded-lg border border-zinc-200 bg-white p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold text-zinc-900">Test the channels</h2>
          <p className="text-xs text-zinc-500">
            Sends one notification to each configured channel now. It raises no alert and is not
            listed under Notifications.
          </p>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={test.isPending}
          data-testid={tid('heartbeat', 'test')}
          onClick={test.send}
        >
          Send a test notification
        </Button>
      </div>
      {test.isError && (
        <p
          role="alert"
          data-testid={tid('heartbeat', 'test', 'result')}
          className="text-sm text-red-700"
        >
          {refusalOf(test.error, 'The test notification could not be sent.')}
        </p>
      )}
      {test.isSuccess && (
        <ul data-testid={tid('heartbeat', 'test', 'result')} className="space-y-1 text-sm">
          {test.data.channels.map((channel) => (
            <li key={channel.channel} className="[overflow-wrap:anywhere]">
              <span className="font-medium text-zinc-900">{channel.channel}</span>:{' '}
              <span className={channel.delivered ? 'text-green-700' : 'text-red-700'}>
                {outcome(channel)}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
