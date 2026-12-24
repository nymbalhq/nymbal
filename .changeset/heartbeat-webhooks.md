---
'nymbal': minor
'@nymbalhq/config': minor
'@nymbalhq/types': minor
'@nymbalhq/platform': minor
---

`nymbal heartbeat` now fails, and tells you, when your payments provider holds money for orders still pending in the store because its webhooks did not arrive. It is on by default where the provider delivers webhooks (Stripe); set `heartbeat.webhooks: false` to turn it off. A cron environment without the payments provider's key now exits 2 naming it.
