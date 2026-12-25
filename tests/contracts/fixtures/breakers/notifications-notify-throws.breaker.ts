import { runNotificationsContract } from '@nymbalhq/contract-tests'
import { memoryNotifications } from './memory-notifications'

// A push whose failure is thrown instead of answered, for a recovery alone. It must fail the suite.
runNotificationsContract('memory notifications, notify throws', () =>
  memoryNotifications(async ({ notification }) => {
    if (notification.state === 'resolved') throw new Error('the channel refused')
    return { delivered: true, retryable: false }
  }),
)
