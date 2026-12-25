---
'@nymbalhq/importers': patch
'nymbal': patch
---

An import gives a customer's orders to an existing account at their address only when an import made it or its address is confirmed; any other account is left alone, the customer is not imported and their orders have no account, and the report and `--dry-run` say so. Accounts an earlier import joined stay joined; `--fresh` asks about every customer again. Breaking type change: `ExistingStoreLookup.customerEmailExists` is replaced by `customerAt(email)`, which answers the account or null, and `PlanCollision.outcome` gains `'left-alone'`.
