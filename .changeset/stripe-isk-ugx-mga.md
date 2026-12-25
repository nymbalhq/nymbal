---
'@nymbalhq/payments-stripe': patch
---

Stripe now charges and refunds the right amount in ISK, UGX and MGA (before, a hundredth in ISK and UGX and 100 times too much in MGA). Stripe takes whole ariary only, so an MGA amount with cents is refused, not rounded. Needs `@nymbalhq/types` 1.10.0 or later.
