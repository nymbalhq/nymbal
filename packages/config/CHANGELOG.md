# @nymbalhq/config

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

- 0b794ef: With the content role on, categories are reviewed after products: blank or failing SEO copy and blank buying guides get proposals in the Inbox (`categoryFields: []` turns that off, `maxCategories` bounds it). `admin_categories_update` is now an MCP tool, its proposals previewed in the Inbox.
- fd18b7b: `nymbal heartbeat` now fails, and tells you, when your payments provider holds money for orders still pending in the store because its webhooks did not arrive. It is on by default where the provider delivers webhooks (Stripe); set `heartbeat.webhooks: false` to turn it off. A cron environment without the payments provider's key now exits 2 naming it.
- 17ab8c5: `commerce.notifications`: the store tells you when `nymbal heartbeat` finds it broken and once when it recovers, through a log line (`native`), a signed webhook (`webhook`) or a package, and mails `commerce.notifications.email`. Each run is recorded; migration `notifications` adds the `notifications` and `heartbeat_runs` tables. `runNotificationsContract` certifies a provider.

### Patch Changes

- a3c43c2: A peer with an IPv4-compatible IPv6 address (`::a.b.c.d`) is no longer trusted as the proxy `a.b.c.d`: its `X-Forwarded-For`, `X-Forwarded-Host`, `X-Forwarded-Proto` and client-address header are ignored. `compileTrust(list)` in `@nymbalhq/config` is the matcher the server uses. Breaking: `trustSuggestion` now returns `string | null`, `null` for such an address.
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

- bad1a72: Breaking: `agents.acp.apiKey` and `NYMBAL_ACP_API_KEY` are removed; list each assistant's key by name in `agents.acp.keys`, such as `[{ name: 'muse', key: env('NYMBAL_ACP_API_KEY_MUSE') }]`.
  An ACP order's source is `agent:<name>` of the key that opened it and each activity entry's actor `acp:<name>` of the key that sent it; `nymbal doctor` lists the keys by name.
- 64b219c: Breaking: an address's country must be an ISO 3166-1 two-letter code (`UK`, `United Kingdom` and `GBR` are refused; use `GB`), and a US region a state's code or name; the config refuses a non-ISO country in `store.shipFrom`, tax and shipping rates.
  The address form picks the country, and a US state, from a list.
- 689edc3: `commerce.shipping.pricing: 'carrier'` (default `'table'`) charges what the shipping adapter rates (EasyPost with an `apiKey`): it needs `defaultWeightGrams`, `store.shipFrom`, no table rows and an adapter that declares `rates`; the cart is one parcel of variant weights (set by the WooCommerce importer or the API until the admin has a weight field), and a carrier that is down or slower than 5 s answers 503 `checkout.shipping_unavailable`.
  `POST /api/checkout/quote` has a built-in limit of 30 a minute per cart, counted as `/api/checkout`'s; raise it the same way for load tests. The shipping contract asks for a carrier and a service name that stay the same between calls.
  Breaking: `CheckoutError` gains `shipping_unavailable` (an exhaustive switch over its codes stops compiling), an order's `metadata.shipping.provider` is any provider name rather than only `native`, and the ACP surface's deps take `shippingPricing`.
- 452299f: `agents.roles.content`: a weekly night-shift review that proposes product SEO titles and descriptions for the Inbox, checked against copy rules and the product's own facts; `nymbal eval content` scores it.
  Product pages use a product's `seoTitle` and `seoDescription` for the `<title>` and meta description when set. Breaking: the product document and the SDK's `DenormalisedProduct` gain required `seoTitle` and `seoDescription` (run `nymbal replay`), and the demo seed leaves both blank.
- 924fe84: With `commerce.ai` set, the night shift's search, order and refund insights get a suggested next step from the model, shown only when every figure in it is one the store gave; `nightShift.ai.maxInsightsPerNight` caps it (5 by default, 0 turns it off). `InsightView` gains `guidance` and `guidanceWithheld`.
- b598c5c: A nightly job writes insights about stock running out, searches that found nothing, falling orders or checkout success, rising refunds and the store's own failures, configured under `nightShift: { enabled, at }` (on, from 03:00 store time, by default). Each is published as the new event `insight.created.v1`.
- 09d8bff: `nymbal heartbeat` checks once, for cron, that the store takes an order and that a saved card can be charged and refunded; turn on `features.heartbeat` and set the `heartbeat` block. A checkout with the heartbeat address is placed and cancelled without payment (`checkout.synthetic`) and kept out of the admin's lists (`?source=synthetic` lists them).
  Payments adapters gain `chargeSavedCard` behind a `saved-card` capability (native stub and Stripe); Stripe ignores the heartbeat charge's webhooks.
- aec9558: New stores get `renovate.json` (one pull request per Nymbal release) and a workflow job running `nymbal update-check`, which lets a security update merge itself only under the `renovate/auto-updates` preset and when it adds no migration and the compatibility matrix certifies it. Breaking: `features.autoUpdates` is removed from the config; delete it from `nymbal.config.ts`.
- da9c72b: `security.auth.legacy.remote.url` names an endpoint on your old platform that a sign-in asks, until `until`, about a shopper with no password here; set `NYMBAL_LEGACY_AUTH_SECRET` to its shared secret. The contract is in the importing guide.
- c1411ad: New `@nymbalhq/promotions-talon-one`: `commerce.promotions: { provider: 'talon-one', config: { baseUrl, apiKey, currency } }` lets Talon.One decide every code and code-less campaign, priced under the store's totals rule.
  A paid order closes its promotions engine session and a cancelled order cancels it, once, for an engine that supports it, so Talon.One counts a code's use and gives it back.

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

- 6822798: Shoppers can reset a forgotten password by email (`/account/forgot-password`) and change it on `/account/profile`, which signs out every other session; one account's failed sign-ins are refused past ten times the login limit until a reset.
  Breaking: `security.auth.accessTtl` must be 1m to 1h and `refreshTtl` longer than it, or the store refuses to start, naming the field.
  Per-address rate limits now count an IPv6 client by its /64, where before each full address was its own bucket.
- b74f305: Discount codes: a `promotions` commerce slot with a native engine, `POST /api/cart/codes` and admin routes under `/api/admin/promotions`.
  Cart, order and charge now come from one totals function; `POST /api/checkout` accepts `expectedTotalMinor` and refuses any other total.
- 6ce7da1: Breaking: on a store with an email provider, `POST /api/auth/register` answers 202 "check your email" for every address and signs nobody in until the mailed link (`/account/verify-email`) is followed; `security.auth.verification: 'off'` keeps the old behaviour, and a `native` store is `off` by default.
  Support can send the link again or mark the email confirmed from the customer's admin page; `nymbal doctor` and the admin dashboard warn when sign-ups are not confirmed or mail may not be arriving.
  Until an address is confirmed, a later register for it replaces the waiting account's password; its owner can still set their own with Forgot password.
  A store scaffolded before this release needs the template's `/account/verify-email` page before it adds an email provider, or the mailed link lands on a missing page.
- f7ad028: `commerce.shipping.rates` sets flat delivery options per country (optional `freeOverMinor`); `POST /api/checkout/quote` (MCP `checkout_quote`) prices the cart with shipping and tax, the checkout element and ACP show it and send `shippingOptionId` and `expectedTotalMinor`, and a checkout charging shipping or tax on top with no `expectedTotalMinor` is refused.
  Tax rows gain `taxShipping` (default `true`): a store that zero-rates goods through `codes` still taxes delivery at the row's percent unless the row sets `taxShipping: false`.
  Breaking: the SDK drops `setShippingMethod` and `ShippingMethod`; use `quote()` and `selectShippingOption(id)` (`useCheckout()`: `requestQuote` and `selectShippingOption`), and the state's `quote` and `quoting`.
- 4ad006f: Checkout charges tax from `commerce.tax.rates` (a row per country or US state, optional per-code rates; `onUnavailable: 'refuse' | 'native'`), and `store.pricesIncludeTax: true` extracts it from prices, shown as "Tax (included)"; a store with no rates is unchanged.
  Tax added on top of prices is charged only when `POST /api/checkout` sends the taxed total as `expectedTotalMinor`; the checkout element and agent checkouts do not send it yet, so they are refused on such a store.
  Breaking for a `custom` tax adapter: `calculate` is replaced by `capabilities()` and `quote()` (optional `commit` and `refund`); run `runTaxContract` from `@nymbalhq/contract-tests` against it.
- 4097e20: `dist/kit.js` puts a cart on a WordPress theme with one script tag and two meta tags, and a set-up that cannot work says why in the console. `POST /api/alerts/subscribe` accepts `linkOrigin`, held to `http.cors.allowedOrigins` and the new `http.cors.kitOrigins` (a site listed there gets CORS on the cart's routes alone), and `createNymbalClient` an `alertLinkOrigin`, so alert links reach the store.
- 749d08d: `nymbal import --source woocommerce --password-hashes <file>` loads WordPress password hashes (`wp db query "SELECT user_email, user_pass FROM wp_users" --skip-column-names`) for imported customers, who then sign in with their WordPress password once and hold a Nymbal one. Set `security.auth.legacy.until` (a date at most 366 days ahead) first: after it, old hashes are refused and swept. `security.auth.legacy.maxCost: 11 | 12` accepts the costlier bcrypt WordPress writes on PHP 8.4, at the price of slower refused sign-ins until that date.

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

- 04e0cfe: Admin MCP tool results no longer carry customers' emails, phones, street lines or postcodes; `agents.mcp.withhold` lists what is withheld and each result names it in `withheld`. Breaking for admin MCP clients that read those fields: set `agents.mcp.withhold: []` to send them.

### Patch Changes

- ec032f4: Breaking: a `store.timezone` that is not an IANA time zone (such as `London` or `GMT+1`) is now refused at startup; use a zone such as `Europe/London`.
- Updated dependencies [5b51750]
- Updated dependencies [70380e7]
- Updated dependencies [3991ca5]
  - @nymbalhq/types@1.8.0

## 1.7.0

### Minor Changes

- 071e340: The admin's assistant sends a customer's email, phone, street lines and postcode to the AI provider as placeholders (`[email-1]`) and shows you the real values; choose the fields in `agents.assistant.mask` (`[]` turns it off). `nymbal doctor` names the AI host and what it receives.

### Patch Changes

- Updated dependencies [071e340]
  - @nymbalhq/types@1.7.0

## 1.6.0

### Minor Changes

- 0700627: Agentic checkout over ACP (beta, off by default): with `agents.acp.enabled` and `NYMBAL_ACP_API_KEY` set, a shopping agent opens a checkout session at `/api/acp` and pays with a delegated token (a Stripe Shared Payment Token) for a normal store order.
- 37d8f4a: Shipping adapters declare `rates`, `labels` and `tracking` and have only those methods (`rate`, `createLabel` and the new `startTracking` are optional; `track()` and `ShippingTracking` are removed; rate and label params and results are reshaped; native declares none), `GET /api/capabilities` reports `shipping`, and `runShippingContract` checks the words against the methods.
  A shipped order's tracking number is registered with a provider that declares `tracking`: `@nymbalhq/shipping-easypost` with an `apiKey` (which also rates and buys labels), or the new `@nymbalhq/shipping-aftership`.
  `store.shipFrom` sets the address the store ships from.
- 7cb17f1: An agent's admin write is now a proposal you approve or reject in the admin's new Inbox (`/admin/inbox`); approving runs it once, as you. Migration `0021_proposals` adds the table.
  `agents.autoApprove: ['product.update', …]` approves the commands it names at the call; a money command (`order.refund`, `order.markPaid`) cannot be listed and stops the store at boot, so only `agents.mcp.writes: 'apply'` runs those unasked.
  `admin_settings_put` is no longer an agent tool, and the client name an MCP agent sends in `_meta` is now kept on its proposals.
- 5d95ad2: A store answers shopping agents out of the box: a UCP 2026-08-25 profile at `/.well-known/ucp`, its catalogue search and checkout tools at `POST /api/ucp/mcp`, and a `continue_url` that hands the agent's cart to your checkout page.
  The API also serves `/robots.txt` (named AI crawlers allowed, shopper and admin paths kept out), `/llms.txt` and `/agents/products.json`.
  Set `agents.ucp.links` to your privacy and terms pages; `agents.ucp.enabled` and `agents.crawl` (`robots`, `llms`, `feed`, `allow`, `others`) turn each part off or change it.
- 5240c52: The API's routes are MCP tools for agents, at `POST /api/mcp` (bearer, no cookie) and through `nymbal mcp`, a stdio bridge an MCP host launches (`NYMBAL_MCP_URL`, `NYMBAL_MCP_TOKEN` or `NYMBAL_MCP_EMAIL`/`NYMBAL_MCP_PASSWORD`).
  A tool that runs a command only proposes it until you set `agents: { mcp: { writes: 'apply' } }`; `agents.mcp.enabled: false` turns the endpoint off.
  `@nymbalhq/http` now depends on the MCP TypeScript SDK, which brings Zod 4.
- 9d42cd4: The assistant's writes after it reads store data (a review, an order note, a description) always wait in the Inbox, at most ten a turn, and approval cards show the value now beside the value proposed.
  `agents.assistant.customerData: false` keeps tools that answer customer emails, phones and addresses off the assistant; the docs list them. The assistant can no longer clear a saved setting.
  `nymbal eval assistant` asks 25 golden questions, five of them injection questions, and exits 0 at 22 or more.
- a4a8db6: The API runs on Fastify 5, drizzle-orm 0.45 and Zod 4. `FastifyHttpAdapter.registerPlugin` takes a Fastify 5 plugin, and `@nymbalhq/config` exports Zod 4 schemas.
  A DELETE sent with `Content-Type: application/json` and no body now answers 400.
- c9fe50b: Set `NYMBAL_ORIGIN_SECRET` and the API answers only requests that carry it in `X-Nymbal-Origin`, so traffic must cross your CDN (`/health`, `/ready` and the same machine excepted).
  With Cloudflare, `nymbal security:apply` creates it, adds the header at the edge and reads `CF-Connecting-IP`; add Zone › Transform Rules › Edit to an existing token, as every `security:*` command now reads that phase.
- ac55979: With the default JWT secret, `nymbal dev` listens on 127.0.0.1 only, and a custom server (`createApp` plus its own adapter) on a non-loopback host now throws `config.default_jwt_secret_exposed` outside production too: set `NYMBAL_JWT_SECRET`.
  Cookies are `Secure` exactly when the public URL (`NYMBAL_PUBLIC_URL`, else `store.url`) is https; descriptions are stored sanitised (one saved before this version is not rewritten: re-save any that came from an untrusted source); a rotated refresh token replayed after 30 s signs its customer out everywhere; a 500 no longer shows a driver's message.
  The WooCommerce importer fetches images only over http(s) from public addresses or the store's own host, and stores only image types.
- 1a5b417: Breaking: `http.trustProxy` and `NYMBAL_TRUST_PROXY_HOPS` are removed; list the proxies in front in `NYMBAL_TRUSTED_PROXIES` (default `loopback`; `uniquelocal` on Fly and Railway, which `nymbal deploy` now sets). `X-Forwarded-For` counts only from a listed proxy, and `NYMBAL_CLIENT_IP_HEADER` reads one header such as `True-Client-IP` from them.
  `nymbal deploy nginx|apache|caddy` writes a web server config for your own server.
  `createHttpServer` takes `network: app.network`; a security adapter may offer these values through `network()`.

### Patch Changes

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

- f05e635: Any provider name loads `@nymbalhq/<slot>-<provider>`, or the package its block names with `package:` (`security`
  too), so a third-party adapter needs no Nymbal release; a mistyped provider gets "did you mean", not an install line.
  Breaking: write `documentStore: { provider: 'redis' }` for `documentStore: 'redis'`, and the same for `eventBus` and
  `media`.
  Breaking: `@nymbalhq/config` `KNOWN_INFRASTRUCTURE` is now `ADAPTER_CATALOGUE` and `COMMAND_STORES`; `@nymbalhq/platform`
  `PROVIDER_PACKAGES` and `importProviderPackage` are now `resolveChoice` and `importAdapterModule`; error code
  `config.security_adapter_unknown` is now `adapter.provider_unknown`.
- bb453b8: New `algolia` search provider (`@nymbalhq/search-algolia`, `nymbal add algolia`), matching as native search does. Fill
  it once with `nymbal replay --to search`. A restart no longer rebuilds a search index that lives in a package.
- 59e1639: New `easypost` shipping provider (`@nymbalhq/shipping-easypost`): set `shipping.provider: 'easypost'`, and its tracker
  webhooks (`/api/webhooks/easypost`) mark a shipped order delivered.
- ca1a5f6: A new store runs in production with no config edit: `NYMBAL_JWT_SECRET` (written into `.env` by `create-nymbal-app`,
  set as a platform secret by `nymbal deploy`) signs tokens when the config names no `security.auth.jwtSecret`.
  `http.trustProxy` takes a hop count, and `NYMBAL_TRUST_PROXY_HOPS` sets it at run time (the deploy recipes set 1), so
  rate limits key on the shopper behind the platform's proxy, not on the proxy or a forged `X-Forwarded-For`.
  Breaking: `registerAllRoutes` needs `jwtSecret` (`resolveAuthSecret(config, process.env).secret`).
- 95dad2e: New `mailgun` email provider (`@nymbalhq/email-mailgun`): it sends over Mailgun's SMTP relay, and its bounce and
  complaint webhooks stop alert mail to bad addresses. Set Mailgun's webhook URL to `/api/webhooks/mailgun`.
- c778b26: Order links now expire (48 hours from checkout, 30 days from the email). After that the shopper enters their email,
  or asks for a new link. Signed-in shoppers go to their account's order page.

  Breaking: an order read with its key no longer returns `billingAddress`, phones or `customerId`, and `ShopperOrder`
  makes every field the confirmation page does not show optional.

- a67f867: New `resend` email provider (`@nymbalhq/email-resend`): it sends over Resend's SMTP relay, and its bounce and
  complaint webhooks stop alert mail to bad addresses. Set Resend's webhook URL to `/api/webhooks/resend`.
- ab6c631: New `ses` email provider (`@nymbalhq/email-ses`): it sends over Amazon SES SMTP, and its SNS bounce and complaint
  notifications stop alert mail to bad addresses. Subscribe the SNS topic to `/api/webhooks/ses` over HTTPS.

### Patch Changes

- Updated dependencies [f05e635]
- Updated dependencies [0b51500]
- Updated dependencies [965b85a]
- Updated dependencies [c778b26]
- Updated dependencies [d9c8c5a]
- Updated dependencies [d0b44ed]
  - @nymbalhq/types@1.5.0

## 1.4.0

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

- `security.adapter: 'cloudflare'` with `security.cloudflare` (`zoneId`, `apiToken`), `geo.block`, `customRules` and
  `managedRulesets`. **Breaking:** `'aws-waf'` and `'akamai'` now fail at start; use `middleware` or `cloudflare`.
- Every commerce slot block takes an optional `package`, for `nymbal test:contracts --package`.
- `events.retentionDays` (default 30) and `events.archive`; the archive bucket may not be the public media bucket.

## 1.1.0

- `infrastructure.documentStore`, `eventBus`, `redis` and `media` list only what is built. **Breaking:** delete
  `infrastructure.cloud` and `infrastructure.compute`; any unknown value or key now fails `loadConfig`.
- `infrastructure.media: 's3'` with an optional `infrastructure.s3` block. Credentials come from the AWS SDK's default
  chain, never the config.
- `loadConfig()` returns the config module's `adapters` export beside the config.

## 1.0.0

- **Breaking:** each slot's `provider` must be one of `KNOWN_PROVIDERS` or `custom`. Change `ai: { provider: 'native' }`
  to `'none'`, and SMTP mail to `email: { provider: 'smtp', config: { smtp } }`.

## 0.2.0

- First release under `@nymbalhq`.
- Built-in login and register rate limits sit under `security.rateLimit`. **Breaking:** `http.trustProxy` defaults to
  `false`; set it to `true` behind a proxy.
- `DEFAULT_JWT_SECRET` is exported, and a production store refuses to start with it.
