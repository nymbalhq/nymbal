'use client'

import Link from 'next/link'
import { useActionState } from 'react'
import styles from '@/styles/pages/error.module.css'
import { confirmNewsletterAction, unsubscribeNewsletterAction } from './actions'

const PAGES = {
  confirm: {
    action: confirmNewsletterAction,
    title: 'Confirm your subscription',
    message: 'Press the button to join the newsletter this email asked for.',
    label: 'Confirm',
    doneTitle: "You're subscribed",
    done: 'Thanks for confirming your address.',
    doneId: 'newsletter-confirmed',
    invalid: 'It may be from an older email, or you have unsubscribed since.',
  },
  unsubscribe: {
    action: unsubscribeNewsletterAction,
    title: 'Unsubscribe from the newsletter',
    message: 'Press the button to take this address off the list.',
    label: 'Unsubscribe',
    doneTitle: "You're unsubscribed",
    done: "You're off the list. If a newsletter still reaches you, use the unsubscribe link in it.",
    doneId: 'newsletter-unsubscribed',
    invalid: 'Check that the whole link from the email was opened.',
  },
}

export type NewsletterLink = keyof typeof PAGES

/** What a newsletter link the store refuses shows, or one opened with no token. */
export function NewsletterLinkInvalid({ link }: { link: NewsletterLink }) {
  return (
    <div className={styles.page}>
      <div className={styles.wrapper}>
        <h1 className={styles.title}>This link is not valid</h1>
        <p className={styles.message}>{PAGES[link].invalid}</p>
        <div className={styles.actions}>
          <Link href="/products" className={styles.homeLink}>
            Browse Products
          </Link>
        </div>
      </div>
    </div>
  )
}

/**
 * A newsletter link's page: opening it changes nothing, so a mail scanner that fetches it, or runs its scripts, leaves
 * the subscription as it was. The button posts the token to a server action, with JavaScript on or off.
 */
export function NewsletterLinkForm({ link, token }: { link: NewsletterLink; token: string }) {
  const page = PAGES[link]
  const [state, formAction, pending] = useActionState(page.action, null)

  if (state === 'invalid') return <NewsletterLinkInvalid link={link} />
  if (state === 'done') {
    return (
      <div className={styles.page} data-testid={page.doneId}>
        <div className={styles.wrapper}>
          <h1 className={styles.title}>{page.doneTitle}</h1>
          <p className={styles.message}>{page.done}</p>
          <div className={styles.actions}>
            <Link href="/products" className={styles.homeLink}>
              Browse Products
            </Link>
          </div>
        </div>
      </div>
    )
  }
  return (
    <form action={formAction} className={styles.page}>
      <div className={styles.wrapper}>
        <h1 className={styles.title}>{page.title}</h1>
        <p className={styles.message}>{page.message}</p>
        <input type="hidden" name="token" value={token} />
        <div className={styles.actions}>
          <button
            type="submit"
            className={styles.homeLink}
            data-testid={`newsletter-${link}-submit`}
            disabled={pending}
          >
            {page.label}
          </button>
        </div>
      </div>
    </form>
  )
}
