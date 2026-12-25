import { notifierClaimsSuite } from '../support/suites/notifier-claims.js'

// Who may send a notification, on SQLite: several processes' stores on one file, whose writers take turns.
notifierClaimsSuite('sqlite', async () => undefined)
