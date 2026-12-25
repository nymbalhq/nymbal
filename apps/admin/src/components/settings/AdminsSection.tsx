import { useRef, useState, type FormEvent } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { api, refusalOf } from '@/lib/api'
import { ADMIN_BASE } from '@/lib/sign-in-target'
import { urlPath } from '@/lib/url-path'

interface StoreAdmin {
  id: string
  email: string
  /** The signed-in admin's own row. */
  you: boolean
}

const ADMINS = '/api/admin/admins'
const ADMINS_KEY = ['admins']

function addedText(email: string): string {
  const signIn = `${window.location.origin}${ADMIN_BASE}/login`
  return `Added. We mailed ${email} a link to set a password; it works for 15 minutes, then they can use Forgot password on the shop. They sign in here: ${signIn}`
}

/** Who the store's admins are; one added by email, one removed after a question. The caller's own row has no Remove. */
export function AdminsSection() {
  const queryClient = useQueryClient()
  const { data, isLoading, error } = useQuery({
    queryKey: ADMINS_KEY,
    queryFn: () => api.get<{ admins: StoreAdmin[] }>(ADMINS),
  })
  const [email, setEmail] = useState('')
  const [message, setMessage] = useState<{ text: string; refused: boolean } | null>(null)
  const [confirming, setConfirming] = useState<StoreAdmin | null>(null)
  const [busy, setBusy] = useState(false)
  // `busy` reaches the buttons only at the next render, after a rapid second click has landed.
  const sending = useRef(false)
  const addField = useRef<HTMLInputElement>(null)
  // The question has no trigger of its own: where the focus goes when it closes.
  const focusNext = useRef<HTMLElement | null>(null)

  const send = async (write: () => Promise<unknown>, done: string, failed: string) => {
    if (sending.current) return false
    sending.current = true
    setBusy(true)
    try {
      await write()
      setMessage({ text: done, refused: false })
      return true
    } catch (err) {
      setMessage({ text: refusalOf(err, failed), refused: true })
      return false
    } finally {
      sending.current = false
      setBusy(false)
      // Not awaited: an Add clears its field now, so a slow read cannot erase an address typed after it.
      void queryClient.invalidateQueries({ queryKey: ADMINS_KEY })
    }
  }

  const add = async (e: FormEvent) => {
    e.preventDefault()
    const address = email.trim()
    if (address === '') return
    const added = await send(
      () => api.post<StoreAdmin>(ADMINS, { email: address }),
      addedText(address),
      'The admin was not added.',
    )
    if (added) setEmail('')
  }

  const remove = (admin: StoreAdmin) => {
    // The row and its button are about to go.
    focusNext.current = addField.current
    setConfirming(null)
    void send(
      () => api.delete<{ id: string }>(urlPath`/api/admin/admins/${admin.id}`),
      `Removed ${admin.email} as an admin.`,
      'The admin was not removed.',
    )
  }

  return (
    <section className="rounded-lg border border-zinc-200 bg-white px-4 pb-4">
      <header className="border-b border-zinc-100 py-3">
        <h2 className="text-sm font-semibold text-zinc-900">Admins</h2>
        <p className="text-xs text-zinc-500">
          Everyone here can sign in to this admin and add or remove admins.
        </p>
      </header>
      {isLoading ? (
        <Skeleton className="mt-3 h-16 w-full" />
      ) : data === undefined ? (
        <p data-testid="admins-error" className="mt-3 text-sm text-red-600">
          {refusalOf(error, 'The admins could not be loaded.')}
        </p>
      ) : (
        <ul aria-label="Admins" className="divide-y divide-zinc-100">
          {data.admins.map((admin) => (
            <li
              key={admin.id}
              data-testid={`admins-row-${admin.id}`}
              className="flex items-center gap-2 py-2 text-sm"
            >
              <span className="min-w-0 flex-1 truncate text-zinc-900">{admin.email}</span>{' '}
              {admin.you ? (
                <span className="text-xs text-zinc-500">you</span>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid={`admins-remove-${admin.id}`}
                  disabled={busy}
                  onClick={(e) => {
                    focusNext.current = e.currentTarget
                    setConfirming(admin)
                  }}
                >
                  Remove
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      <form className="mt-3 flex gap-2" onSubmit={(e) => void add(e)}>
        <Input
          ref={addField}
          type="email"
          aria-label="Email address of the new admin"
          placeholder="name@example.com"
          autoComplete="off"
          data-testid="admins-add-email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
        <Button
          type="submit"
          size="sm"
          className="h-9"
          data-testid="admins-add-submit"
          disabled={busy || email.trim() === ''}
        >
          Add admin
        </Button>
      </form>
      {message !== null && (
        <p
          data-testid="admins-message"
          role={message.refused ? 'alert' : 'status'}
          className={
            message.refused ? 'mt-2 text-sm text-red-600' : 'mt-2 text-sm text-zinc-700 break-all'
          }
        >
          {message.text}
        </p>
      )}
      {confirming !== null && (
        <Dialog open onOpenChange={(open) => !open && setConfirming(null)}>
          <DialogContent
            className="max-w-sm"
            onCloseAutoFocus={(e) => {
              e.preventDefault()
              focusNext.current?.focus()
            }}
          >
            <DialogHeader>
              <DialogTitle className="break-all leading-snug">
                Remove {confirming.email}?
              </DialogTitle>
              <DialogDescription>
                Their sessions end and they can no longer sign in to this admin; a tab they have
                open may keep working for up to 15 minutes. Their shop account stays.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="outline" onClick={() => setConfirming(null)}>
                Cancel
              </Button>
              <Button variant="destructive" onClick={() => remove(confirming)}>
                Remove
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </section>
  )
}
