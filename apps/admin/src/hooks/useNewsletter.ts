import { useQuery } from '@tanstack/react-query'
import { api } from '@/lib/api'

export interface NewsletterSubscriber {
  email: string
  /** ISO 8601. */
  confirmedAt: string
}

/** The confirmed newsletter subscribers, the latest first; read only while `enabled`. */
export function useNewsletter(enabled: boolean) {
  return useQuery({
    queryKey: ['newsletter', 'list'],
    queryFn: async () =>
      (await api.get<{ subscribers: NewsletterSubscriber[] }>('/api/admin/newsletter')).subscribers,
    enabled,
  })
}
