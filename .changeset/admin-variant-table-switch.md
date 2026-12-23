---
'@nymbalhq/admin': patch
---

The product page's Variants tab always shows the variants of the product open, with prices, GTINs and weights changed elsewhere, and Save no longer writes an old value over one of those changes.
A variant edit made while a save is in flight stays unsaved until the next Save sends it.
A half-typed image URL no longer carries over to the next product.
