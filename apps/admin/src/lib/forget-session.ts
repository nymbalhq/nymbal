import { useAssistant } from '@/hooks/useAssistant'
import { useCommandPalette } from '@/hooks/useCommandPalette'
import { useNotifications } from '@/hooks/useNotifications'
import { queryClient } from '@/lib/query-client'
import { useEventTicker } from '@/realtime/handlers'

/** Drops all that the ended session read: the next sign-in in this tab may be somebody else's. */
export function forgetSession(): void {
  queryClient.clear()
  useAssistant.getState().stop()
  useAssistant.setState({ exchanges: [], busy: false })
  useNotifications.getState().clearAll()
  useEventTicker.setState({ events: [] })
  useCommandPalette.getState().close()
}
