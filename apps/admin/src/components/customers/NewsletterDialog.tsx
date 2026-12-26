import { useState } from 'react'
import { Download, Mail } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog'
import { Skeleton } from '@/components/ui/skeleton'
import { useNewsletter, type NewsletterSubscriber } from '@/hooks/useNewsletter'
import { formatDate } from '@/lib/dates'

const FILE_NAME = 'newsletter-subscribers.csv'

// An accepted address holds no comma, quote or `=`, and a time none either, so no field needs escaping.
function download(subscribers: NewsletterSubscriber[]): void {
  const lines = ['email,confirmed_at', ...subscribers.map((s) => `${s.email},${s.confirmedAt}`)]
  const url = URL.createObjectURL(new Blob([`${lines.join('\n')}\n`], { type: 'text/csv' }))
  const link = document.createElement('a')
  link.href = url
  link.download = FILE_NAME
  document.body.appendChild(link)
  link.click()
  link.remove()
  URL.revokeObjectURL(url)
}

/** The Newsletter button and the list it opens; closing the list gives the button the focus back. */
export function NewsletterDialog() {
  const [open, setOpen] = useState(false)
  const { data: subscribers, isPending, isError, refetch } = useNewsletter(open)

  // The list on screen may be minutes old; the file is meant to be the list as it stands, so the press reads it again.
  // A failed read leaves the query in error, which the dialog shows, and saves nothing.
  async function downloadFresh(): Promise<void> {
    const fresh = await refetch()
    if (fresh.isSuccess) download(fresh.data)
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="outline" data-testid="newsletter-open">
          <Mail className="mr-1 h-4 w-4" />
          Newsletter
        </Button>
      </DialogTrigger>
      <DialogContent className="max-w-lg" data-testid="newsletter-dialog">
        <DialogHeader>
          <DialogTitle>Newsletter subscribers</DialogTitle>
          <DialogDescription>
            Nymbal collects these addresses but does not send newsletters. Download the list and
            import it into your mail service. The file is a copy: download a fresh one before each
            import, and remove anyone no longer in it.
          </DialogDescription>
        </DialogHeader>
        {isError ? (
          <p className="text-sm text-red-600">The newsletter list could not be loaded.</p>
        ) : isPending ? (
          <div className="space-y-2">
            {Array.from({ length: 4 }).map((_, i) => (
              <Skeleton key={i} className="h-6 w-full" />
            ))}
          </div>
        ) : subscribers.length === 0 ? (
          <p className="text-sm text-zinc-500">No newsletter subscribers yet.</p>
        ) : (
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-3">
              <p className="text-sm text-zinc-700">
                {subscribers.length} {subscribers.length === 1 ? 'subscriber' : 'subscribers'}
              </p>
              <Button
                size="sm"
                onClick={() => void downloadFresh()}
                data-testid="newsletter-download"
              >
                <Download className="mr-1 h-4 w-4" />
                Download
              </Button>
            </div>
            <ul className="max-h-80 divide-y divide-zinc-100 overflow-y-auto rounded-md border border-zinc-200">
              {subscribers.map((s) => (
                <li key={s.email} className="flex justify-between gap-3 px-3 py-2 text-sm">
                  <span className="truncate text-zinc-800">{s.email}</span>
                  <span className="shrink-0 text-zinc-500">{formatDate(s.confirmedAt)}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
