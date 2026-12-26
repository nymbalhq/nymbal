# @nymbalhq/promotions-talon-one

## 0.1.1

### Patch Changes

- 4870b86: Published again from a protected environment. No change in behaviour.

## 0.1.0

### Minor Changes

- c1411ad: New `@nymbalhq/promotions-talon-one`: `commerce.promotions: { provider: 'talon-one', config: { baseUrl, apiKey, currency } }` lets Talon.One decide every code and code-less campaign, priced under the store's totals rule.
  A paid order closes its promotions engine session and a cancelled order cancels it, once, for an engine that supports it, so Talon.One counts a code's use and gives it back.
