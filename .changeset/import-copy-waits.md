---
'@nymbalhq/importers': minor
'@nymbalhq/platform': minor
'@nymbalhq/types': minor
'nymbal': minor
---

AI copy written during `nymbal import` now waits in the admin's Inbox as one proposal per product, and the shop keeps the imported text until you approve it; `--rollback` rejects the copy still waiting. `ImportReport.enriched.enriched` is now `proposed`, and `ImportReport.copyWaiting` counts the copy waiting.
`GET /api/admin/import-copy` lists that copy apart from other proposals, and `POST /api/admin/proposals/:id/approve` takes `{ "unchanged": true }` to skip copy whose product text has changed since.
