---
'@nymbalhq/types': minor
'@nymbalhq/config': minor
'@nymbalhq/platform': minor
'@nymbalhq/contract-tests': minor
'nymbal': minor
---

`commerce.notifications`: the store tells you when `nymbal heartbeat` finds it broken and once when it recovers, through a log line (`native`), a signed webhook (`webhook`) or a package, and mails `commerce.notifications.email`. Each run is recorded; migration `notifications` adds the `notifications` and `heartbeat_runs` tables. `runNotificationsContract` certifies a provider.
