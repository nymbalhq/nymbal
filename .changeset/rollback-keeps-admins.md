---
'@nymbalhq/platform': patch
'@nymbalhq/importers': patch
'nymbal': patch
---

`nymbal import --rollback` keeps an imported customer who has since been made an admin, and says how many it kept. `ImportRemovalService.removeCustomer` can answer `'kept-admin'`, and `RollbackReport` gains `adminsKept`.
