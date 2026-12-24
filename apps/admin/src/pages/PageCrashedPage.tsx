import { useRouteError } from 'react-router'
import { Button } from '@/components/ui/button'

/** What a page that threw shows, in place of React Router's own screen, which speaks to developers. */
export function PageCrashedPage() {
  const error = useRouteError()
  return (
    <div role="alert" className="flex flex-col items-center px-4 py-24 text-center">
      <h1 className="text-base font-semibold text-zinc-700">This page stopped working</h1>
      <p className="mt-1 text-sm text-zinc-500">
        Reload it to carry on. What you had not saved here is lost.
      </p>
      {error instanceof Error && (
        <p className="mt-3 max-w-full font-mono text-xs text-zinc-500 [overflow-wrap:anywhere]">
          {error.message}
        </p>
      )}
      <div className="mt-6">
        <Button variant="outline" onClick={() => window.location.reload()}>
          Reload
        </Button>
      </div>
    </div>
  )
}
