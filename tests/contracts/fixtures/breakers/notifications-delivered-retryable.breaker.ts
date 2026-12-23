import { runNotificationsContract } from '@nymbalhq/contract-tests'
import { memoryNotifications } from './memory-notifications'

// A push answered as delivered and as worth another try, which would tell the merchant twice. It must fail the suite.
runNotificationsContract('memory notifications, delivered and retryable', () =>
  memoryNotifications(async () => ({ delivered: true, retryable: true })),
)
