---
'nymbal': minor
'@nymbalhq/platform': minor
---

While a paid order left pending keeps the heartbeat's webhooks alert firing, a further one is pushed too, at most once in six hours; the push lists every such order in `data.subjects`, and `RaiseInput` gains `subjects` for a raise that names what it is about one by one.
