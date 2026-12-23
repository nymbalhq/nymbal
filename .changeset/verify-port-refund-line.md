---
'@nymbalhq/platform': patch
'nymbal': patch
---

`nymbal verify` and `nymbal preview` stop when another process takes the storefront's port before it starts, and a refund's `variantId` must pick out one line of one product (`refund.line_unknown` otherwise). The stock-runway and checkout insights keep to their thresholds at the boundary; `nymbal eval content --only` refuses a list naming no case.
