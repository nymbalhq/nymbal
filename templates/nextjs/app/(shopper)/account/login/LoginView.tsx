'use client'

import { useCallback } from 'react'
import Link from 'next/link'
import { LoginForm } from '@nymbalhq/react'
import styles from '@/styles/pages/account.module.css'

/**
 * `serverHtml` is the form as the server rendered it, `target` the store path to go to once signed in, and
 * `confirmsSignUps` whether the store asks sign-ups to confirm their email (page.tsx).
 */
export function LoginView({
  serverHtml,
  target,
  confirmsSignUps,
}: {
  serverHtml: string
  target: string
  confirmsSignUps: boolean
}) {
  // A full load, so the badge shows the account's cart joined with this browser's; `replace`, so Back never shows this
  // form again with the password typed in.
  const onSignedIn = useCallback(() => {
    window.location.replace(target)
  }, [target])

  return (
    <div className={styles.authPage}>
      <div className={styles.authCard}>
        <h1 className={styles.authTitle}>Sign In</h1>
        <p className={styles.authSubtitle}>Welcome back. Enter your credentials to continue.</p>
        <LoginForm onSignedIn={onSignedIn} serverHtml={serverHtml} />
        <p className={styles.authForgot}>
          <Link href="/account/forgot-password" data-testid="forgot-password-link">
            Forgot password?
          </Link>
        </p>
        {confirmsSignUps && (
          <p className={styles.authForgot}>
            <Link href="/account/verify-email" data-testid="verify-resend-link">
              Didn&apos;t get the confirmation email?
            </Link>
          </p>
        )}
        <p className={styles.authFooter}>
          Don&apos;t have an account? <Link href="/account/register">Create one</Link>
        </p>
      </div>
    </div>
  )
}
