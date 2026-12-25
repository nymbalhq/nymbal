'use client'

import { SessionList } from '@nymbalhq/react'

/** `serverHtml` is the list as the server rendered it (page.tsx). */
export function SessionsView({ serverHtml }: { serverHtml: string }) {
  return <SessionList serverHtml={serverHtml} />
}
