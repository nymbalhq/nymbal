'use server'

import { headers } from 'next/headers'
import { pressNewsletterLink, shopperHeaders } from '@/lib/api'

/** What a press of a newsletter page's button shows: the store took the link, or refused it. */
export type NewsletterLinkResult = 'done' | 'invalid'

async function press(
  link: 'confirm' | 'unsubscribe',
  form: FormData,
): Promise<NewsletterLinkResult> {
  const token = form.get('token')
  if (typeof token !== 'string' || token === '') return 'invalid'
  return (await pressNewsletterLink(link, token, shopperHeaders(await headers())))
    ? 'done'
    : 'invalid'
}

// The token is posted on from this server, so the browser needs no CSRF cookie.
export async function confirmNewsletterAction(
  _previous: NewsletterLinkResult | null,
  form: FormData,
): Promise<NewsletterLinkResult> {
  return press('confirm', form)
}

export async function unsubscribeNewsletterAction(
  _previous: NewsletterLinkResult | null,
  form: FormData,
): Promise<NewsletterLinkResult> {
  return press('unsubscribe', form)
}
