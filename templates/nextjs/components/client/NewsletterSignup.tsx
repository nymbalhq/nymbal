'use client'

import { useRef, useState, type FormEvent } from 'react'
import type { StoreCapabilities } from '@nymbalhq/types'
import { getNymbalClient } from '@/lib/client'
import styles from '@/styles/pages/home.module.css'

type State = 'idle' | 'sending' | 'sent' | 'failed'

const note = {
  marginTop: 'var(--nymbal-spacing-sm)',
  fontSize: 'var(--nymbal-font-size-sm)',
}

/**
 * The home page's newsletter form, only where the store's email reaches a mailbox: elsewhere no confirmation could
 * arrive, so no address is asked for. One subscribe per press: a second click or Enter while it is out is ignored.
 */
export function NewsletterSignup({ email }: { email: StoreCapabilities['email'] | null }) {
  const [state, setState] = useState<State>('idle')
  const inFlight = useRef(false)

  if (email?.delivers !== true) return null

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (inFlight.current) return
    inFlight.current = true
    setState('sending')
    const address = String(new FormData(event.currentTarget).get('email') ?? '')
    try {
      await getNymbalClient().adapter.newsletter.subscribe({ email: address })
      setState('sent')
    } catch {
      setState('failed')
    } finally {
      inFlight.current = false
    }
  }

  return (
    <section className={`container ${styles.newsletter}`} data-testid="newsletter-signup">
      <div className={styles.newsletterInner}>
        <h2 className={styles.newsletterTitle}>Stay in the loop</h2>
        <p className={styles.newsletterText}>
          Subscribe to our newsletter for new arrivals, exclusive offers, and style inspiration.
        </p>
        <form
          method="dialog"
          onSubmit={onSubmit}
          className={styles.newsletterForm}
          data-testid="newsletter-form"
        >
          <input
            type="email"
            name="email"
            className={styles.newsletterInput}
            required
            placeholder="Enter your email"
            aria-label="Email address"
            data-testid="newsletter-email"
          />
          <button
            type="submit"
            className={styles.newsletterButton}
            disabled={state === 'sending'}
            data-testid="newsletter-submit"
          >
            Subscribe
          </button>
        </form>
        <p style={note}>We&apos;ll email you a link to confirm. You can unsubscribe at any time.</p>
        {state === 'sent' && (
          <p role="status" style={note} data-testid="newsletter-notice">
            Check your inbox to confirm. Nothing arrived? Check the address and subscribe again.
          </p>
        )}
        {state === 'failed' && (
          <p role="alert" className="form-error" style={note} data-testid="newsletter-error">
            Something went wrong. Please try again.
          </p>
        )}
      </div>
    </section>
  )
}
