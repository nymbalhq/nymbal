---
'@nymbalhq/platform': patch
---

A new migration adds a unique index on reviews (product, customer) for reviews with a customer, so the database itself refuses a second review by one customer of one product. Guest and imported reviews (no customer) are not limited.
