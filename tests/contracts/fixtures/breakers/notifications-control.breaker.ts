import { runNotificationsContract } from '@nymbalhq/contract-tests'
import { memoryNotifications } from './memory-notifications'

runNotificationsContract('memory notifications', () => memoryNotifications())
