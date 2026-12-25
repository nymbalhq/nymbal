---
'@nymbalhq/platform': minor
'@nymbalhq/types': minor
---

The admin gains a Heartbeat page (`g h`): each check's last result, the recorded runs with their orders, and the notifications the store raised with whether each arrived. Its button sends a test notification to every channel and shows how each took it.

If you embed the platform: pass `app.notifier` to `registerAllRoutes` (its deps gain `notifier`), and a `Notifier` of your own now implements `test` and `channels`.
