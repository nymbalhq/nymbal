---
'@nymbalhq/importers': minor
'@nymbalhq/platform': patch
'nymbal': patch
---

The WooCommerce import gives each product its tax class as its tax code (`not-taxable` for one WooCommerce does not tax) and reports each code to map under `commerce.tax.rates[].codes`; orders placed at tax-inclusive prices import as inclusive, and the import warns when WooCommerce's prices include tax and `store.pricesIncludeTax` says otherwise.
