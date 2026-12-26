import type { Metadata } from 'next'
import { NewsletterLinkForm, NewsletterLinkInvalid } from '../NewsletterLinkForm'

export const metadata: Metadata = { title: 'Newsletter' }

interface PageProps {
  searchParams: Promise<{ token?: string | string[] }>
}

// The unsubscribe link in a confirmation email: it shows the button and calls no API until the button is pressed.
export default async function UnsubscribeNewsletterPage({ searchParams }: PageProps) {
  const { token } = await searchParams
  const value = typeof token === 'string' ? token : ''
  if (value === '') return <NewsletterLinkInvalid link="unsubscribe" />
  return <NewsletterLinkForm link="unsubscribe" token={value} />
}
