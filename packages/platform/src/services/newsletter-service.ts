import { v7 as uuidv7 } from 'uuid'
import {
  EVT_NEWSLETTER_CONFIRMED,
  EVT_NEWSLETTER_REQUESTED,
  EVT_NEWSLETTER_UNSUBSCRIBED,
  HttpError,
} from '@nymbalhq/types'
import { audit } from '../audit/audit.js'
import type { CommandStore } from '../db/command-store.js'
import { normaliseEmail } from '../email-address.js'
import type { EventPublisher } from '../events/publisher.js'
import type { Repositories } from '../repositories/index.js'
import type { NewsletterSubscriber } from '../repositories/newsletter-subscription.js'
import { ALERT_CONFIRMATION_INTERVAL_MS } from './alert-service.js'
import { newAlertToken } from './alert-token.js'

export interface NewsletterService {
  /**
   * Answers `pending` whatever the address's account or subscription, so the answer reveals neither. Writes and
   * publishes `newsletter.requested.v1` only when a confirmation is due: for a new address, one that left, or one still
   * pending whose last confirmation was asked for at least the interval ago.
   */
  subscribe(input: {
    email: string
    /** The request's `Origin` header: the storefront the links in its mail point at. */
    origin: string | undefined
  }): Promise<{ status: 'pending' }>
  confirm(token: string): Promise<{ status: 'active' }>
  unsubscribe(token: string): Promise<{ status: 'unsubscribed' }>
  /** The merchant's list: every confirmed address that has not left and is not suppressed. */
  subscribers(): Promise<NewsletterSubscriber[]>
}

export interface CreateNewsletterServiceDeps {
  store: CommandStore
  repos: Repositories
  publisher: EventPublisher
  /** `http.cors.allowedOrigins`: the storefronts, which serve the link pages. A `*` entry matches no origin. */
  allowedOrigins: readonly string[]
  /** Whether the store's email reaches a mailbox; a store whose email only logs takes no subscription. */
  delivers(): boolean
}

function linkInvalid(): HttpError {
  return new HttpError(404, 'This link is not valid or no longer applies', {
    code: 'newsletter.link_invalid',
  })
}

export function createNewsletterService(deps: CreateNewsletterServiceDeps): NewsletterService {
  const { store, repos, publisher } = deps
  const origins = new Set(deps.allowedOrigins.filter((origin) => origin !== '*'))

  return {
    async subscribe({ email, origin }) {
      return store.transaction(async (tx) => {
        audit.note('newsletter.subscribe')
        if (!deps.delivers()) {
          throw new HttpError(409, 'This store does not send newsletter confirmations', {
            code: 'newsletter.unavailable',
          })
        }
        if (origin === undefined || !origins.has(origin)) {
          throw new HttpError(
            400,
            'The request does not come from one of the store’s storefronts',
            {
              code: 'newsletter.origin_not_allowed',
            },
          )
        }
        const at = new Date()
        const row = await repos.newsletterSubscription.requestConfirmation(tx, {
          id: uuidv7(),
          email: normaliseEmail(email),
          confirmToken: newAlertToken(),
          unsubscribeToken: newAlertToken(),
          origin,
          at,
          dueBefore: new Date(at.getTime() - ALERT_CONFIRMATION_INTERVAL_MS),
        })
        if (row !== null) {
          audit.note('newsletter.subscribe', [{ type: 'newsletter', id: row.id }])
          await publisher.publish(EVT_NEWSLETTER_REQUESTED, { subscriptionId: row.id })
        }
        return { status: 'pending' as const }
      })
    },

    async confirm(token) {
      return store.transaction(async (tx) => {
        audit.note('newsletter.confirm')
        const row = await repos.newsletterSubscription.findByConfirmToken(tx, token)
        if (row === null || row.status === 'unsubscribed') throw linkInvalid()
        audit.note('newsletter.confirm', [{ type: 'newsletter', id: row.id }])
        if (
          await repos.newsletterSubscription.move(tx, row.id, 'active', ['pending'], new Date())
        ) {
          await publisher.publish(EVT_NEWSLETTER_CONFIRMED, { subscriptionId: row.id })
        }
        return { status: 'active' as const }
      })
    },

    async unsubscribe(token) {
      return store.transaction(async (tx) => {
        audit.note('newsletter.unsubscribe')
        const row = await repos.newsletterSubscription.findByUnsubscribeToken(tx, token)
        if (row === null) throw linkInvalid()
        audit.note('newsletter.unsubscribe', [{ type: 'newsletter', id: row.id }])
        const moved = await repos.newsletterSubscription.move(
          tx,
          row.id,
          'unsubscribed',
          ['pending', 'active'],
          new Date(),
        )
        if (moved) await publisher.publish(EVT_NEWSLETTER_UNSUBSCRIBED, { subscriptionId: row.id })
        return { status: 'unsubscribed' as const }
      })
    },

    subscribers() {
      return store.read((tx) => repos.newsletterSubscription.listSubscribers(tx))
    },
  }
}
