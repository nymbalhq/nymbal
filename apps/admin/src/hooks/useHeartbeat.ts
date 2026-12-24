import { useCallback, useRef } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import type { HeartbeatReport, NotificationTestChannel } from '@nymbalhq/types'
import { api } from '@/lib/api'

/** What the heartbeat recorded and what the store told its merchant, as the server answers it. */
export function useHeartbeat() {
  return useQuery({
    queryKey: ['heartbeat'],
    queryFn: () => api.get<HeartbeatReport>('/api/admin/heartbeat'),
  })
}

/**
 * Sends a test notification. A press while one is out does nothing, even before the re-render disables the button;
 * each press that sends carries a key of its own (the api client makes one per admin write).
 */
export function useTestNotification() {
  const sending = useRef(false)
  const mutation = useMutation({
    mutationFn: () =>
      api.post<{ channels: NotificationTestChannel[] }>('/api/admin/notifications/test'),
    onSettled: () => {
      sending.current = false
    },
  })
  const { mutate } = mutation
  const send = useCallback(() => {
    if (sending.current) return
    sending.current = true
    mutate()
  }, [mutate])
  return { ...mutation, send }
}
