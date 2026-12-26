# @nymbalhq/contract-tests

## 1.12.0

### Patch Changes

- 4870b86: Published again from a protected environment. No change in behaviour.
- Updated dependencies [6715b30]
- Updated dependencies [0b26c08]
- Updated dependencies [31cacc1]
- Updated dependencies [4870b86]
- Updated dependencies [2fac1dc]
  - @nymbalhq/types@1.12.0

## 1.11.0

### Minor Changes

- 17ab8c5: `commerce.notifications`: the store tells you when `nymbal heartbeat` finds it broken and once when it recovers, through a log line (`native`), a signed webhook (`webhook`) or a package, and mails `commerce.notifications.email`. Each run is recorded; migration `notifications` adds the `notifications` and `heartbeat_runs` tables. `runNotificationsContract` certifies a provider.

### Patch Changes

- 533c85a: The shipping contract takes `repeatBuysMs`, the timeout of the case that buys labels repeatedly, for a run against a provider's real API. It stays 30 s unless given.
- Updated dependencies [e71fd74]
- Updated dependencies [0b794ef]
- Updated dependencies [e529933]
- Updated dependencies [dd6fa22]
- Updated dependencies [fd18b7b]
- Updated dependencies [2c2c534]
- Updated dependencies [17ab8c5]
  - @nymbalhq/types@1.11.0

## 1.10.0

### Minor Changes

- 689edc3: `commerce.shipping.pricing: 'carrier'` (default `'table'`) charges what the shipping adapter rates (EasyPost with an `apiKey`): it needs `defaultWeightGrams`, `store.shipFrom`, no table rows and an adapter that declares `rates`; the cart is one parcel of variant weights (set by the WooCommerce importer or the API until the admin has a weight field), and a carrier that is down or slower than 5 s answers 503 `checkout.shipping_unavailable`.
  `POST /api/checkout/quote` has a built-in limit of 30 a minute per cart, counted as `/api/checkout`'s; raise it the same way for load tests. The shipping contract asks for a carrier and a service name that stay the same between calls.
  Breaking: `CheckoutError` gains `shipping_unavailable` (an exhaustive switch over its codes stops compiling), an order's `metadata.shipping.provider` is any provider name rather than only `native`, and the ACP surface's deps take `shippingPricing`.
- 7e965d7: `runEmailFeedbackContract` takes an optional `policyRejection` sample (a permanent failure with a 5.7.x status) and checks it is classified `soft`.

### Patch Changes

- Updated dependencies [64b219c]
- Updated dependencies [ebf8ea0]
- Updated dependencies [6e82231]
- Updated dependencies [d64b5ed]
- Updated dependencies [689edc3]
- Updated dependencies [452299f]
- Updated dependencies [14246b8]
- Updated dependencies [8b16c14]
- Updated dependencies [7e6ec0c]
- Updated dependencies [660a7a9]
- Updated dependencies [f5bfc9a]
- Updated dependencies [8efbf8d]
- Updated dependencies [924fe84]
- Updated dependencies [b598c5c]
- Updated dependencies [09d8bff]
- Updated dependencies [da9c72b]
- Updated dependencies [84cecf1]
- Updated dependencies [ce6de60]
  - @nymbalhq/types@1.10.0

## 1.9.0

### Minor Changes

- c9bb448: `runPaymentsContract` now checks `listRefunds`: an adapter that loses a refund's key, lists another payment's refund or moves money while listing fails the suite.
- b74f305: Discount codes: a `promotions` commerce slot with a native engine, `POST /api/cart/codes` and admin routes under `/api/admin/promotions`.
  Cart, order and charge now come from one totals function; `POST /api/checkout` accepts `expectedTotalMinor` and refuses any other total.
- f7ad028: `commerce.shipping.rates` sets flat delivery options per country (optional `freeOverMinor`); `POST /api/checkout/quote` (MCP `checkout_quote`) prices the cart with shipping and tax, the checkout element and ACP show it and send `shippingOptionId` and `expectedTotalMinor`, and a checkout charging shipping or tax on top with no `expectedTotalMinor` is refused.
  Tax rows gain `taxShipping` (default `true`): a store that zero-rates goods through `codes` still taxes delivery at the row's percent unless the row sets `taxShipping: false`.
  Breaking: the SDK drops `setShippingMethod` and `ShippingMethod`; use `quote()` and `selectShippingOption(id)` (`useCheckout()`: `requestQuote` and `selectShippingOption`), and the state's `quote` and `quoting`.
- 4ad006f: Checkout charges tax from `commerce.tax.rates` (a row per country or US state, optional per-code rates; `onUnavailable: 'refuse' | 'native'`), and `store.pricesIncludeTax: true` extracts it from prices, shown as "Tax (included)"; a store with no rates is unchanged.
  Tax added on top of prices is charged only when `POST /api/checkout` sends the taxed total as `expectedTotalMinor`; the checkout element and agent checkouts do not send it yet, so they are refused on such a store.
  Breaking for a `custom` tax adapter: `calculate` is replaced by `capabilities()` and `quote()` (optional `commit` and `refund`); run `runTaxContract` from `@nymbalhq/contract-tests` against it.

### Patch Changes

- Updated dependencies [86aed8e]
- Updated dependencies [6822798]
- Updated dependencies [b74f305]
- Updated dependencies [c9bb448]
- Updated dependencies [d29f7e1]
- Updated dependencies [6ce7da1]
- Updated dependencies [f7ad028]
- Updated dependencies [5a71306]
- Updated dependencies [4ad006f]
  - @nymbalhq/types@1.9.0

## 1.8.0

### Minor Changes

- c347277: Breaking: a spent credit balance or quota is now `adapter.quota_exceeded` and an overloaded provider (529) `adapter.overloaded`; code that branched on `adapter.invalid_request`, `adapter.rate_limited` or `adapter.unavailable` for these must check the new codes, and an AI adapter certified with @nymbalhq/contract-tests must reject a 529 with `adapter.overloaded`.
  AI errors also carry the provider's own message (up to 200 characters, keys and the conversation removed), so "anthropic answered 400" reads why.

### Patch Changes

- Updated dependencies [5b51750]
- Updated dependencies [70380e7]
- Updated dependencies [3991ca5]
  - @nymbalhq/types@1.8.0

## 1.7.0

### Patch Changes

- Updated dependencies [071e340]
  - @nymbalhq/types@1.7.0

## 1.6.0

### Minor Changes

- 37d8f4a: Shipping adapters declare `rates`, `labels` and `tracking` and have only those methods (`rate`, `createLabel` and the new `startTracking` are optional; `track()` and `ShippingTracking` are removed; rate and label params and results are reshaped; native declares none), `GET /api/capabilities` reports `shipping`, and `runShippingContract` checks the words against the methods.
  A shipped order's tracking number is registered with a provider that declares `tracking`: `@nymbalhq/shipping-easypost` with an `apiKey` (which also rates and buys labels), or the new `@nymbalhq/shipping-aftership`.
  `store.shipFrom` sets the address the store ships from.
- d441055: `AiAdapter.chat(messages, { system, maxTokens })` on Anthropic and the new `@nymbalhq/ai-openai` (`config: { model, baseUrl? }`, any OpenAI-compatible server).
  A custom ai adapter must now add `chat()`; `nymbal test:contracts --package` certifies it.
  Each call makes one attempt within `timeoutMs` (60 s by default) and throws an `AdapterError` that never carries the key.
- 061bc68: `chat()` takes `tools` and a `signal` and answers `toolCalls`, and `chatStream()` streams the answer, on Anthropic and OpenAI. A custom ai adapter's `chat()` must now return `toolCalls` (`[]` when none).
  `@nymbalhq/ai-openai` sends `max_completion_tokens` to api.openai.com and `max_tokens` to any other host; `tokenField` in its config overrides it.
  Anthropic requests no longer go through `@anthropic-ai/sdk`, so `DEBUG=true` prints neither the key nor the conversation.
- f2c9a19: Signed-in shoppers can review a product (`POST /api/reviews`, 10 an hour per IP): one review per product, pending moderation, verified when they bought it (event `review.submitted.v1`); a guest sees "Sign in to write a review". `GET /api/products/:id/reviews` no longer publishes customer or order ids, and `GET /api/capabilities` reports `reviews`, so a reviews provider without `submit` shows no form.
  Breaking for a reviews adapter or a kernel composed by hand: `ReviewSubmission` carries `author`, an adapter without `submit` rejects with `ReviewRefusedError`, and `buildServices` takes `reviews`. A scaffolded store copies `src/lib/reviews.ts` and `src/pages/product/[slug].astro` (Astro) or `lib/reviews.ts` and `app/(catalog)/product/[slug]/page.tsx` (Next.js).

### Patch Changes

- afa9aac: The event bus handler-failure case checks that the other handlers finished before the publish settled by their order, not by how long it took, so it no longer fails an adapter on a busy machine.
- 853d563: Every package has a README on npm. `nymbal mcp` now passes on the name and version of the MCP host that connected, so proposals, carts and orders record that agent rather than a generic client.
  `create-nymbal-app` ends by naming where to report a problem.
- Updated dependencies [0700627]
- Updated dependencies [37d8f4a]
- Updated dependencies [86ad196]
- Updated dependencies [00c2f07]
- Updated dependencies [7cb17f1]
- Updated dependencies [5d95ad2]
- Updated dependencies [5240c52]
- Updated dependencies [d441055]
- Updated dependencies [061bc68]
- Updated dependencies [12e3285]
- Updated dependencies [9d42cd4]
- Updated dependencies [7a136c9]
- Updated dependencies [2be0e86]
- Updated dependencies [2fbb296]
- Updated dependencies [c9fe50b]
- Updated dependencies [853d563]
- Updated dependencies [c52ac10]
- Updated dependencies [13a6b2d]
- Updated dependencies [f2c9a19]
- Updated dependencies [ac55979]
- Updated dependencies [07ff236]
- Updated dependencies [402a5d1]
- Updated dependencies [1a5b417]
  - @nymbalhq/types@1.6.0

## 1.5.0

### Minor Changes

- 965b85a: Email adapters can report bounces and complaints from `receiveWebhook` as `<provider>.bounced.v1` and
  `<provider>.complained.v1`; a hard bounce or a complaint stops alert mail to that address. Webhooks may be
  form-encoded or plain text. `runEmailFeedbackContract` certifies an email adapter's bounces and complaints.
- d9c8c5a: Shipping adapters can report tracking updates from `receiveWebhook` as `<provider>.tracking.v1`; a delivered update
  marks the shipped order delivered. `runShippingTrackingContract` certifies a shipping adapter's tracking updates.
  Breaking for a kernel composed by hand: `registerHandlers` takes `orders` (the order service).

### Patch Changes

- Updated dependencies [f05e635]
- Updated dependencies [0b51500]
- Updated dependencies [965b85a]
- Updated dependencies [c778b26]
- Updated dependencies [d9c8c5a]
- Updated dependencies [d0b44ed]
  - @nymbalhq/types@1.5.0

## 1.4.0

### Minor Changes

- d724fd2: Breaking for event bus adapters: when a handler of a named subscription throws, `publish` now rejects with `adapter.handler_failed` (build it with `handlerFailedError`), once every matching handler has finished. Unnamed subscriptions are still only logged.
  The contract suite's throwing-handler delivery case now expects the rejection, and gains the handler-failure cases.
- 6f73872: Any commerce adapter can take webhooks at `POST /api/webhooks/<providerName>` by implementing the optional `receiveWebhook(rawBody, headers)`; a delivery sent twice, even at once, is processed once. Its events must be named `<providerName>.<event>.v<n>` and listed in `producesEvents`, each payload a plain JSON object. `/api/webhooks/stripe` is unchanged.
  `runWebhookContract` certifies an adapter's `receiveWebhook`, and `webhookDeliveryProblem` from `@nymbalhq/types` gives the rule both apply, the first reason a delivery is refused or null.
- d546cd3: Breaking: `createNativeAiAdapter` is removed; it threw on every call. Set `ai: { provider: 'none' }` or `'anthropic'` in its place.
  `runAiContract` and the `ai` kind of `nymbal test:contracts` are removed; test a custom AI adapter with your own suite.

### Patch Changes

- Updated dependencies [8e06b03]
- Updated dependencies [295dab6]
- Updated dependencies [d724fd2]
- Updated dependencies [6f73872]
- Updated dependencies [ff6559d]
- Updated dependencies [8e06b03]
- Updated dependencies [75989c8]
- Updated dependencies [dbf1425]
- Updated dependencies [c8588b2]
  - @nymbalhq/types@1.4.0

## 1.3.0

### Patch Changes

- Updated dependencies [0cfbcf2]
  - @nymbalhq/types@1.3.0

## 1.2.0

- First release: the suites every adapter passes (`run<Kind>Contract`, `contractSuites`), for certifying your own with
  `nymbal test:contracts --package`.
- The document store suite checks `replaceCollection`, so a third-party store must implement it.
