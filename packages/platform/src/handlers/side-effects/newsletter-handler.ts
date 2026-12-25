import {
  EVT_NEWSLETTER_REQUESTED,
  type EmailAdapter,
  type EventBusAdapter,
  type EventHandler,
  type Logger,
  type NewsletterRequestedV1Payload,
} from '@nymbalhq/types'
import type { Repositories } from '../../repositories/index.js'

/** The handler name of each confirmation's record, keyed by its event: a redelivered event sends nothing more. */
const HANDLER = 'email:newsletter'

export interface RegisterNewsletterHandlerDeps {
  eventBus: EventBusAdapter
  email: EmailAdapter
  logger: Logger
  repos: Pick<Repositories, 'newsletterSubscription' | 'emailSuppression' | 'processedEvent'>
  storeName: string
}

export async function registerNewsletterHandler(
  deps: RegisterNewsletterHandlerDeps,
): Promise<void> {
  const { eventBus, email, logger, repos, storeName } = deps
  const { store } = repos.processedEvent

  // The service publishes a request only when a confirmation is due, so the mail goes to any row still pending: one
  // confirmed or left since is sent nothing. A suppressed address is skipped, and the log names the row, never the
  // address.
  const onRequested: EventHandler<NewsletterRequestedV1Payload> = async (event) => {
    const { subscriptionId } = event.payload
    const found = await store.read(async (tx) => {
      if (await repos.processedEvent.seen(tx, HANDLER, event.id)) return null
      const row = await repos.newsletterSubscription.findById(tx, subscriptionId)
      if (row === null || row.status !== 'pending') return null
      return (await repos.emailSuppression.isSuppressed(tx, row.email)) ? 'suppressed' : row
    })
    if (found === null) return
    if (found === 'suppressed') {
      logger.info(
        { subscriptionId, eventId: event.id },
        'newsletter mail skipped: the address is suppressed',
      )
      return
    }
    const token = (value: string) => encodeURIComponent(value)
    await email.sendTransactional({
      template: 'newsletter-confirm',
      to: found.email,
      vars: {
        storeName,
        confirmUrl: `${found.origin}/newsletter/confirm?token=${token(found.confirmToken)}`,
        unsubscribeUrl: `${found.origin}/newsletter/unsubscribe?token=${token(found.unsubscribeToken)}`,
      },
    })
    await store.transaction((tx) =>
      repos.processedEvent.markProcessed(tx, HANDLER, event.id, new Date()),
    )
  }

  await eventBus.subscribe(EVT_NEWSLETTER_REQUESTED, onRequested as EventHandler, {
    name: 'email-newsletter-requested',
  })
}
