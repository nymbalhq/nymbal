'use client'

import { useEffect, useState, type ReactNode } from 'react'
import { usePathname } from 'next/navigation'
import { useAuth } from '@nymbalhq/react'
import { restoreSession } from '@/lib/client'

export const PUBLIC_AUTH_PATHS = [
  '/account/login',
  '/account/register',
  '/account/forgot-password',
  '/account/reset-password',
  '/account/verify-email',
]

export function AuthGuard({ children }: { children: ReactNode }) {
  const { isAuthenticated, loading } = useAuth()
  const pathname = usePathname()
  // The shopper is only known to be signed out once the page load's session restore has settled; redirecting before
  // that would sign a reloading shopper out.
  const [restored, setRestored] = useState(false)

  const isPublicAuthPath = PUBLIC_AUTH_PATHS.includes(pathname)

  useEffect(() => {
    let active = true
    void restoreSession().finally(() => {
      if (active) setRestored(true)
    })
    return () => {
      active = false
    }
  }, [])

  useEffect(() => {
    if (restored && !loading && !isAuthenticated && !isPublicAuthPath) {
      // A full load, as the Astro guard makes: a session that ends on this page leaves the cart store holding its cart
      // until the store is read again.
      window.location.replace(`/account/login?redirect=${encodeURIComponent(pathname)}`)
    }
  }, [restored, loading, isAuthenticated, isPublicAuthPath, pathname])

  if (isPublicAuthPath) {
    return <>{children}</>
  }

  if (!restored || loading) {
    return (
      <div className="loading-center">
        <div className="spinner spinner-lg" role="status">
          <span className="visually-hidden">Loading...</span>
        </div>
      </div>
    )
  }

  if (!isAuthenticated) {
    return null
  }

  return <>{children}</>
}
