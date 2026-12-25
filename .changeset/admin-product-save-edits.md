---
'@nymbalhq/admin': patch
'@nymbalhq/platform': patch
---

Saving a product in the admin sends only the fields you edited, so a change saved meanwhile from elsewhere is no longer written over, and text typed during a save is kept. An existing product's slug is read-only. In a product update a variant entry may leave out `priceMinor` to keep its price.
