---
'nymbal': patch
---

`nymbal test:contracts --package` leaves the project's `node_modules` alone under Vitest 5, which would otherwise keep its module cache there. Vitest 3, 4 and 5 all certify an adapter.
