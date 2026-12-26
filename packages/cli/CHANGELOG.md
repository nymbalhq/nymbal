# nymbal

## 1.12.0

### Minor Changes

- 87f4b25: Settings lists the store's admins: add one by email (they are mailed a link to set a password) or remove one. `nymbal admin add <email>` makes an admin with the password in `NYMBAL_ADMIN_PASSWORD`, for a store's first admin or to get back in.

### Patch Changes

- 6715b30: Approve all and Reject all keep the keyboard's place, count a wait down, name a deleted product without its id, and tell you the result in the Inbox when the page was left mid-run. `nymbal import` says how many products' AI copy failed and no longer prints the store's debug log (`LOG_LEVEL=debug` still does).
- 6715b30: An import gives a customer's orders to an existing account at their address only when an import made it or its address is confirmed; any other account is left alone, the customer is not imported and their orders have no account, and the report and `--dry-run` say so. Accounts an earlier import joined stay joined; `--fresh` asks about every customer again. Breaking type change: `ExistingStoreLookup.customerEmailExists` is replaced by `customerAt(email)`, which answers the account or null, and `PlanCollision.outcome` gains `'left-alone'`.
- 4870b86: Published again from a protected environment. No change in behaviour.
- e741a19: `nymbal import --rollback` keeps an imported customer who has since been made an admin, and says how many it kept. `ImportRemovalService.removeCustomer` can answer `'kept-admin'`, and `RollbackReport` gains `adminsKept`.
- Updated dependencies [6715b30]
- Updated dependencies [6715b30]
- Updated dependencies [8ea5acf]
- Updated dependencies [20f7436]
- Updated dependencies [c149896]
- Updated dependencies [6715b30]
- Updated dependencies [6715b30]
- Updated dependencies [0b26c08]
- Updated dependencies [c72d690]
- Updated dependencies [31cacc1]
- Updated dependencies [4870b86]
- Updated dependencies [e741a19]
- Updated dependencies [87f4b25]
- Updated dependencies [2fac1dc]
  - @nymbalhq/platform@1.12.0
  - @nymbalhq/types@1.12.0
  - @nymbalhq/admin@1.12.0
  - @nymbalhq/importers@0.7.1
  - @nymbalhq/http@1.12.0
  - @nymbalhq/config@1.12.0

## 1.11.0

### Minor Changes

- 8b811fe: `nymbal dev --mailpit` sends the store's mail to a local Mailpit, read at http://localhost:8025, so you can try sign-up by email end to end. It needs `@nymbalhq/email-smtp` in the project, and Docker unless a Mailpit is already running.
- 14e61e1: While a paid order left pending keeps the heartbeat's webhooks alert firing, a further one is pushed too, at most once in six hours; the push lists every such order in `data.subjects`, and `RaiseInput` gains `subjects` for a raise that names what it is about one by one.
- fd18b7b: `nymbal heartbeat` now fails, and tells you, when your payments provider holds money for orders still pending in the store because its webhooks did not arrive. It is on by default where the provider delivers webhooks (Stripe); set `heartbeat.webhooks: false` to turn it off. A cron environment without the payments provider's key now exits 2 naming it.
- 2c2c534: AI copy written during `nymbal import` now waits in the admin's Inbox as one proposal per product, and the shop keeps the imported text until you approve it; `--rollback` rejects the copy still waiting. `ImportReport.enriched.enriched` is now `proposed`, and `ImportReport.copyWaiting` counts the copy waiting.
  `GET /api/admin/import-copy` lists that copy apart from other proposals, and `POST /api/admin/proposals/:id/approve` takes `{ "unchanged": true }` to skip copy whose product text has changed since.
- c181f87: AI copy on import is written from the product's description, options, attributes and categories, and saved only when its claims are in those facts and its SEO fields meet the copy rules; otherwise the product keeps its imported text and the report says why. `nymbal eval import-copy` scores it with your provider.
- 10f5143: `nymbal eval night-shift` scores the night shift's guidance on six seeded cases with your AI provider, each on a throwaway store; `--only <ids>` runs some of them and the tokens line says what it cost.
- 17ab8c5: `commerce.notifications`: the store tells you when `nymbal heartbeat` finds it broken and once when it recovers, through a log line (`native`), a signed webhook (`webhook`) or a package, and mails `commerce.notifications.email`. Each run is recorded; migration `notifications` adds the `notifications` and `heartbeat_runs` tables. `runNotificationsContract` certifies a provider.

### Patch Changes

- 60eafe7: `nymbal test:contracts --package` leaves the project's `node_modules` alone under Vitest 5, which would otherwise keep its module cache there. Vitest 3, 4 and 5 all certify an adapter.
- 1340399: `sanitize-html` is 2.18.2, which closes a script-link bypass in its SVG handling (product descriptions were not affected: they never allow SVG), and the CLI asks for `semver` 7.8.6 or later.
- 3f605b5: In production, or with a public `NYMBAL_PUBLIC_URL`, `nymbal seed` needs `NYMBAL_ADMIN_PASSWORD` set to a password of your own: without one it writes nothing and exits 1. `nymbal deploy fly` and `railway` set it and `NYMBAL_ADMIN_EMAIL` from `.env`, and the seed no longer prints a password you set.
  If you seeded a live store without that variable, sign in as its admin and change the password at `/account/profile` on
  the storefront; a storefront made before 1.9.0 first adds `<nymbal-change-password-form>` to that page.
- da419b5: `nymbal verify` and `nymbal preview` stop when another process takes the storefront's port before it starts, and a refund's `variantId` must pick out one line of one product (`refund.line_unknown` otherwise). The stock-runway and checkout insights keep to their thresholds at the boundary; `nymbal eval content --only` refuses a list naming no case.
- fa6544b: `nymbal verify` pays the total its checkout quote gives, so it passes on a store that adds tax on top of its prices and still fails when the store would charge anything else. AI copy on import is never saved from a reply the provider declined or cut short.
- 0d02601: `nymbal verify` starts its storefront on `NYMBAL_STOREFRONT_PORT` when it is set, as `nymbal dev` does.
- 62f4fbd: The WooCommerce import gives each product its tax class as its tax code (`not-taxable` for one WooCommerce does not tax) and reports each code to map under `commerce.tax.rates[].codes`; orders placed at tax-inclusive prices import as inclusive, and the import warns when WooCommerce's prices include tax and `store.pricesIncludeTax` says otherwise.
- Updated dependencies [320c649]
- Updated dependencies [82f6f2b]
- Updated dependencies [283a590]
- Updated dependencies [19d5b2b]
- Updated dependencies [eddeb77]
- Updated dependencies [db5a601]
- Updated dependencies [249dde7]
- Updated dependencies [2c1e41a]
- Updated dependencies [1caef78]
- Updated dependencies [dec5dc5]
- Updated dependencies [da6a66c]
- Updated dependencies [07b4fff]
- Updated dependencies [9667439]
- Updated dependencies [2bc184f]
- Updated dependencies [e71fd74]
- Updated dependencies [0b794ef]
- Updated dependencies [e529933]
- Updated dependencies [9a6ef32]
- Updated dependencies [14e61e1]
- Updated dependencies [dd6fa22]
- Updated dependencies [fd18b7b]
- Updated dependencies [2c2c534]
- Updated dependencies [c181f87]
- Updated dependencies [b8965ed]
- Updated dependencies [2c2c534]
- Updated dependencies [a3c43c2]
- Updated dependencies [10f5143]
- Updated dependencies [17ab8c5]
- Updated dependencies [1340399]
- Updated dependencies [5ebc01e]
- Updated dependencies [2c27364]
- Updated dependencies [2b00f7b]
- Updated dependencies [ba8be0d]
- Updated dependencies [88b395f]
- Updated dependencies [3f605b5]
- Updated dependencies [0cc95eb]
- Updated dependencies [da419b5]
- Updated dependencies [fa6544b]
- Updated dependencies [62f4fbd]
  - @nymbalhq/admin@1.11.0
  - @nymbalhq/platform@1.11.0
  - @nymbalhq/importers@0.7.0
  - @nymbalhq/types@1.11.0
  - @nymbalhq/config@1.11.0
  - @nymbalhq/http@1.11.0

## 1.10.0

### Minor Changes

- 689edc3: `commerce.shipping.pricing: 'carrier'` (default `'table'`) charges what the shipping adapter rates (EasyPost with an `apiKey`): it needs `defaultWeightGrams`, `store.shipFrom`, no table rows and an adapter that declares `rates`; the cart is one parcel of variant weights (set by the WooCommerce importer or the API until the admin has a weight field), and a carrier that is down or slower than 5 s answers 503 `checkout.shipping_unavailable`.
  `POST /api/checkout/quote` has a built-in limit of 30 a minute per cart, counted as `/api/checkout`'s; raise it the same way for load tests. The shipping contract asks for a carrier and a service name that stay the same between calls.
  Breaking: `CheckoutError` gains `shipping_unavailable` (an exhaustive switch over its codes stops compiling), an order's `metadata.shipping.provider` is any provider name rather than only `native`, and the ACP surface's deps take `shippingPricing`.
- 452299f: `agents.roles.content`: a weekly night-shift review that proposes product SEO titles and descriptions for the Inbox, checked against copy rules and the product's own facts; `nymbal eval content` scores it.
  Product pages use a product's `seoTitle` and `seoDescription` for the `<title>` and meta description when set. Breaking: the product document and the SDK's `DenormalisedProduct` gain required `seoTitle` and `seoDescription` (run `nymbal replay`), and the demo seed leaves both blank.
- 09d8bff: `nymbal heartbeat` checks once, for cron, that the store takes an order and that a saved card can be charged and refunded; turn on `features.heartbeat` and set the `heartbeat` block. A checkout with the heartbeat address is placed and cancelled without payment (`checkout.synthetic`) and kept out of the admin's lists (`?source=synthetic` lists them).
  Payments adapters gain `chargeSavedCard` behind a `saved-card` capability (native stub and Stripe); Stripe ignores the heartbeat charge's webhooks.
- aec9558: New stores get `renovate.json` (one pull request per Nymbal release) and a workflow job running `nymbal update-check`, which lets a security update merge itself only under the `renovate/auto-updates` preset and when it adds no migration and the compatibility matrix certifies it. Breaking: `features.autoUpdates` is removed from the config; delete it from `nymbal.config.ts`.
- 3e72f2b: `nymbal replay --to reports` rebuilds report figures from the event log for the days it still holds whole (`--dry-run` counts what would change); run it after upgrading or to repair reports, with the server stopped or idle on SQLite.
- 7e965d7: `nymbal suppressions show <email>` says whether an address is suppressed, why and since when; `nymbal suppressions list [--limit n]` lists suppressed addresses, newest first. `EmailSuppressionRepository.list` backs it.

### Patch Changes

- bad1a72: Breaking: `agents.acp.apiKey` and `NYMBAL_ACP_API_KEY` are removed; list each assistant's key by name in `agents.acp.keys`, such as `[{ name: 'muse', key: env('NYMBAL_ACP_API_KEY_MUSE') }]`.
  An ACP order's source is `agent:<name>` of the key that opened it and each activity entry's actor `acp:<name>` of the key that sent it; `nymbal doctor` lists the keys by name.
- 1b92cb6: `nymbal --version`, `deploy`, `upgrade`, `update-check`, `build` and `config:validate` start faster: the platform is loaded only by the commands that use it.
- 1eead46: `nymbal replay` refuses a store with migrations pending and says to run `nymbal migrate`, instead of failing on a missing column.
  `nymbal dev` and `nymbal start` print a config error's code after its message, as `<message> [<code>]`; `nymbal import --dry-run` refuses a currency mismatch.
- db79bd8: `nymbal import --dry-run` lists a record it cannot read under Errors, counted as refused, instead of stopping, and refuses a product whose own variations share a SKU, as the import does.
  `--concurrency` (and the `concurrency` option) must be a whole number of 1 or more; `--entities` help names all five entities and the real default.
- f5bfc9a: A provider package can declare a secret optional when another setting is set (`optionalWith` on a `settings` entry).
  `@nymbalhq/ai-openai` works with Ollama, vLLM and other keyless OpenAI-compatible servers at a `baseUrl` without a dummy `apiKey`, and sends no `Authorization` header when it has no key.
  A keyless host needs this release of `@nymbalhq/platform` too; with an older kernel the slot stays not configured.
- f7edde7: A tax provider that declares `commit` and `refund` now has paid orders and their refunds filed with it in the background, retried every 5 minutes, and `nymbal doctor` shows a `tax documents` line.
- Updated dependencies [bad1a72]
- Updated dependencies [64b219c]
- Updated dependencies [35ce5da]
- Updated dependencies [8d445ae]
- Updated dependencies [66d24a2]
- Updated dependencies [ebf8ea0]
- Updated dependencies [6e82231]
- Updated dependencies [8112f97]
- Updated dependencies [5f9281b]
- Updated dependencies [4fdb102]
- Updated dependencies [ee2ef8c]
- Updated dependencies [d64b5ed]
- Updated dependencies [689edc3]
- Updated dependencies [d92618d]
- Updated dependencies [452299f]
- Updated dependencies [14246b8]
- Updated dependencies [8b16c14]
- Updated dependencies [152c3c4]
- Updated dependencies [7e6ec0c]
- Updated dependencies [9046d9b]
- Updated dependencies [1eead46]
- Updated dependencies [db79bd8]
- Updated dependencies [660a7a9]
- Updated dependencies [f5bfc9a]
- Updated dependencies [8efbf8d]
- Updated dependencies [924fe84]
- Updated dependencies [b598c5c]
- Updated dependencies [09d8bff]
- Updated dependencies [aec9558]
- Updated dependencies [da9c72b]
- Updated dependencies [a86e406]
- Updated dependencies [91b13f2]
- Updated dependencies [c1411ad]
- Updated dependencies [e0f3f5d]
- Updated dependencies [84cecf1]
- Updated dependencies [3e72f2b]
- Updated dependencies [322a42e]
- Updated dependencies [151fb67]
- Updated dependencies [1193705]
- Updated dependencies [ce6de60]
- Updated dependencies [c17ff1c]
- Updated dependencies [7e965d7]
- Updated dependencies [f7edde7]
- Updated dependencies [797f011]
  - @nymbalhq/config@1.10.0
  - @nymbalhq/platform@1.10.0
  - @nymbalhq/types@1.10.0
  - @nymbalhq/admin@1.10.0
  - @nymbalhq/http@1.10.0
  - @nymbalhq/importers@0.6.0

## 1.9.0

### Minor Changes

- b4134f0: `nymbal events retry` lists dead events and puts them back for the running store to deliver, 100 a run; events older than `events.retentionDays` stay dead, and `nymbal doctor` names the command. Back-in-stock and price-drop alerts now re-read the variant, so a late event no longer mails a stale claim.
- 875c467: `nymbal upgrade` moves a store to the newest release its adapters are certified with, installs and builds it and prints any pending migrations; it refuses, changing nothing, when an adapter fails that release or the compatibility matrix cannot be read.
- d2377f9: `nymbal verify` builds the storefront for production and places an order on a throwaway store, with no secrets or database needed. New stores get `.github/workflows/nymbal.yml`, which runs it on every pull request and push to `main`.
- 6ce7da1: Breaking: on a store with an email provider, `POST /api/auth/register` answers 202 "check your email" for every address and signs nobody in until the mailed link (`/account/verify-email`) is followed; `security.auth.verification: 'off'` keeps the old behaviour, and a `native` store is `off` by default.
  Support can send the link again or mark the email confirmed from the customer's admin page; `nymbal doctor` and the admin dashboard warn when sign-ups are not confirmed or mail may not be arriving.
  Until an address is confirmed, a later register for it replaces the waiting account's password; its owner can still set their own with Forgot password.
  A store scaffolded before this release needs the template's `/account/verify-email` page before it adds an email provider, or the mailed link lands on a missing page.
- db98ee9: `GET /api/admin/reports` (tool `admin_reports_get`) serves daily and hourly sales, the funnel, top products, zero-result searches and stock runway, from history kept past the event log. Adds the `search.zero_results.v1` event and `source`, `currency`, `capturedMinor`, `refundedMinor` and `lineItems` on `order.deleted.v1`. The assistant eval has a 28th question and its pass mark is 25.
- f7ad028: `commerce.shipping.rates` sets flat delivery options per country (optional `freeOverMinor`); `POST /api/checkout/quote` (MCP `checkout_quote`) prices the cart with shipping and tax, the checkout element and ACP show it and send `shippingOptionId` and `expectedTotalMinor`, and a checkout charging shipping or tax on top with no `expectedTotalMinor` is refused.
  Tax rows gain `taxShipping` (default `true`): a store that zero-rates goods through `codes` still taxes delivery at the row's percent unless the row sets `taxShipping: false`.
  Breaking: the SDK drops `setShippingMethod` and `ShippingMethod`; use `quote()` and `selectShippingOption(id)` (`useCheckout()`: `requestQuote` and `selectShippingOption`), and the state's `quote` and `quoting`.
- 2c34f0d: `nymbal suppressions clear <email>` takes an address off the email suppression list.
- 4ad006f: Checkout charges tax from `commerce.tax.rates` (a row per country or US state, optional per-code rates; `onUnavailable: 'refuse' | 'native'`), and `store.pricesIncludeTax: true` extracts it from prices, shown as "Tax (included)"; a store with no rates is unchanged.
  Tax added on top of prices is charged only when `POST /api/checkout` sends the taxed total as `expectedTotalMinor`; the checkout element and agent checkouts do not send it yet, so they are refused on such a store.
  Breaking for a `custom` tax adapter: `calculate` is replaced by `capabilities()` and `quote()` (optional `commit` and `refund`); run `runTaxContract` from `@nymbalhq/contract-tests` against it.
- 749d08d: `nymbal import --source woocommerce --password-hashes <file>` loads WordPress password hashes (`wp db query "SELECT user_email, user_pass FROM wp_users" --skip-column-names`) for imported customers, who then sign in with their WordPress password once and hold a Nymbal one. Set `security.auth.legacy.until` (a date at most 366 days ahead) first: after it, old hashes are refused and swept. `security.auth.legacy.maxCost: 11 | 12` accepts the costlier bcrypt WordPress writes on PHP 8.4, at the price of slower refused sign-ins until that date.

### Patch Changes

- ba1f2b3: `nymbal eval assistant --stamp` records the run's tokens, and a change of the default model now needs a new stamp.
- 86aed8e: Breaking: a command now answers once its events reach the `derived` subscriptions (projections, search, report rollups); mail, webhooks and a store's own subscriptions run after the answer, so a slow mail provider no longer slows requests or shows which addresses have accounts. A derived handler runs at the commit and again on delivery, so it must be idempotent; call `relay.drain()` to wait for every subscription.
- 6822798: Shoppers can reset a forgotten password by email (`/account/forgot-password`) and change it on `/account/profile`, which signs out every other session; one account's failed sign-ins are refused past ten times the login limit until a reset.
  Breaking: `security.auth.accessTtl` must be 1m to 1h and `refreshTtl` longer than it, or the store refuses to start, naming the field.
  Per-address rate limits now count an IPv6 client by its /64, where before each full address was its own bucket.
- 619abd8: `nymbal preview` checkout no longer answers 503 `tax_unavailable`: the preview store taxes at your `commerce.tax.rates`.
- b74f305: Discount codes: a `promotions` commerce slot with a native engine, `POST /api/cart/codes` and admin routes under `/api/admin/promotions`.
  Cart, order and charge now come from one totals function; `POST /api/checkout` accepts `expectedTotalMinor` and refuses any other total.
- Updated dependencies [5118a9c]
- Updated dependencies [2c34f0d]
- Updated dependencies [2c34f0d]
- Updated dependencies [ba1f2b3]
- Updated dependencies [b4134f0]
- Updated dependencies [86aed8e]
- Updated dependencies [d2841a2]
- Updated dependencies [d92c29a]
- Updated dependencies [6822798]
- Updated dependencies [b74f305]
- Updated dependencies [c9bb448]
- Updated dependencies [6339654]
- Updated dependencies [e78beeb]
- Updated dependencies [d29f7e1]
- Updated dependencies [6ce7da1]
- Updated dependencies [f7ad028]
- Updated dependencies [5a71306]
- Updated dependencies [2c34f0d]
- Updated dependencies [4ad006f]
- Updated dependencies [4097e20]
- Updated dependencies [749d08d]
  - @nymbalhq/admin@1.9.0
  - @nymbalhq/platform@1.9.0
  - @nymbalhq/types@1.9.0
  - @nymbalhq/http@1.9.0
  - @nymbalhq/config@1.9.0
  - @nymbalhq/importers@0.5.0

## 1.8.0

### Minor Changes

- 5b51750: Anthropic requests cache the tool definitions and system prompt for later conversations too, so a new assistant conversation reads them from the cache instead of paying to write them again.
  Chat `usage` adds `cacheReadTokens` and `cacheWriteTokens` where the provider reports them (OpenAI: cached prompt tokens), and `nymbal eval assistant` prints token usage per run and in total, also in `--json`.
- 71283b7: `nymbal eval assistant --stamp <file>` records a passing run against Anthropic's or OpenAI's own API: the hash of the assistant's prompt and tools, the provider, the model and the tally. `--json` now includes that hash, and each run's report lists the models that answered.
- 70380e7: The admin's assistant shows a card for each order or customer it read, filled from the store, and sends order and product lists to the AI provider as summaries. `AssistantFrame` gains a `record` event.
  `GET /api/admin/orders` filters by shipping `postcode` and `country` in the store's query and answers `meta.total`; `customer`, `q` and date filters now find orders of any age. MCP tool results of a paged list are `{ items, total }` or `{ items, nextCursor }`, where they were `{ items }`.
  `nymbal eval assistant` asks 27 questions; its default threshold is 24.
- 02133c3: `nymbal eval assistant` accepts a fact in any form its record gives (an order's number, email or shipping name), any read that answers, and reads on questions that need no tool; `--runs <n>` judges each question by majority, `--verbose` prints each call, and an AI provider error on the key, balance or request exits 2. Breaking: `--json` now prints `{ runs, passed, total, threshold, questions, reports }` in place of one report.

### Patch Changes

- Updated dependencies [04e0cfe]
- Updated dependencies [5b51750]
- Updated dependencies [06e65ca]
- Updated dependencies [71283b7]
- Updated dependencies [ec032f4]
- Updated dependencies [70380e7]
- Updated dependencies [02133c3]
- Updated dependencies [3991ca5]
- Updated dependencies [ec032f4]
- Updated dependencies [67a952e]
  - @nymbalhq/config@1.8.0
  - @nymbalhq/platform@1.8.0
  - @nymbalhq/types@1.8.0
  - @nymbalhq/admin@1.8.0
  - @nymbalhq/http@1.8.0
  - @nymbalhq/importers@0.4.2

## 1.7.0

### Patch Changes

- Updated dependencies [071e340]
  - @nymbalhq/platform@1.7.0
  - @nymbalhq/config@1.7.0
  - @nymbalhq/types@1.7.0
  - @nymbalhq/importers@0.4.1
  - @nymbalhq/http@1.7.0
  - @nymbalhq/admin@1.7.0

## 1.6.0

### Minor Changes

- 86ad196: Cmd-K in the admin has an Ask tab: the store's assistant answers from the store's own tools, and every write it wants is a proposal you approve or reject (only `agents.autoApprove` applies one at once). It needs an `ai` provider that can call tools.
  `nymbal eval assistant` asks it 20 golden questions with your key on a throwaway store and exits 0 at 17 or more.
- 00c2f07: Carts and orders record their `source`: `storefront`, `import`, or `agent:<name>` for one a shopping agent opened, kept through the buyer's sign-in. Migration `0022` adds the columns; existing rows read `storefront`.
  The admin dashboard gains an Agents tile (the last 30 days' agent orders and revenue, per agent, and the surfaces on), and an order's page names its source.
  `nymbal doctor` adds an `agents` line that warns when UCP checkout has no privacy or terms link in `agents.ucp.links`, or the public URL is plain http.
- 5d95ad2: A store answers shopping agents out of the box: a UCP 2026-08-25 profile at `/.well-known/ucp`, its catalogue search and checkout tools at `POST /api/ucp/mcp`, and a `continue_url` that hands the agent's cart to your checkout page.
  The API also serves `/robots.txt` (named AI crawlers allowed, shopper and admin paths kept out), `/llms.txt` and `/agents/products.json`.
  Set `agents.ucp.links` to your privacy and terms pages; `agents.ucp.enabled` and `agents.crawl` (`robots`, `llms`, `feed`, `allow`, `others`) turn each part off or change it.
- 5240c52: The API's routes are MCP tools for agents, at `POST /api/mcp` (bearer, no cookie) and through `nymbal mcp`, a stdio bridge an MCP host launches (`NYMBAL_MCP_URL`, `NYMBAL_MCP_TOKEN` or `NYMBAL_MCP_EMAIL`/`NYMBAL_MCP_PASSWORD`).
  A tool that runs a command only proposes it until you set `agents: { mcp: { writes: 'apply' } }`; `agents.mcp.enabled: false` turns the endpoint off.
  `@nymbalhq/http` now depends on the MCP TypeScript SDK, which brings Zod 4.
- 9d42cd4: The assistant's writes after it reads store data (a review, an order note, a description) always wait in the Inbox, at most ten a turn, and approval cards show the value now beside the value proposed.
  `agents.assistant.customerData: false` keeps tools that answer customer emails, phones and addresses off the assistant; the docs list them. The assistant can no longer clear a saved setting.
  `nymbal eval assistant` asks 25 golden questions, five of them injection questions, and exits 0 at 22 or more.
- 2efa507: `nymbal import` charges WooCommerce's sale prices with the regular price as compare-at, keeps counted stock (untracked items at `--untracked-stock`, default 1000), reads weights, sizes and prices in the store's own units and currency, and refuses a store in another currency. Grouped, external and price-less products arrive as drafts; tags, attributes, tax and shipping classes and public custom fields stay in `metadata.woocommerce`, also after AI enrichment.
  What could not be carried over exactly is listed under "Review before launch" in the migration report.
- a8cca3d: `nymbal import --dry-run` reads the WooCommerce store and writes `nymbal-import-plan.json` and `.md`: what the import would create, refuse and skip, slug, SKU and order-number clashes with the source or your store, the fields it never reads, a time estimate and what does not migrate. It imports nothing and opens your store read-only.
- 2fbb296: `nymbal import --rollback` removes every record your imports created (customers that already had an account stay) and refuses once the store has orders or reviews of its own; `--yes` skips the question. Media files are kept.
  The import's state file is saved atomically with a journal beside it, so a stopped import or rollback loses nothing, and an unreadable state file stops `nymbal import` instead of starting again. `--fresh` keeps what earlier runs created.
  New: `order.deleted.v1`, and `services.importRemoval`.
- 0a940fa: `nymbal import --since last` (or `--since <date>`) brings over what changed in WooCommerce since your last import: new products, customers, orders and reviews are created, and imported products take their new names, copy, images and prices (stock is left alone). An imported order that changed is counted, not rewritten; the report gains a "Changes since" section.
  `@nymbalhq/importers` exports `resolveSince` and `ImportSinceError`.
- 73c9738: `nymbal preview --source woocommerce --url … --key … --secret …` imports your WooCommerce store into a throwaway store and serves it on your storefront, and writes `nymbal-preview-report.{json,md}` (counts, differences, drafts) and `nymbal-redirects.csv`; your own store is not touched. A store already scaffolded copies `src/lib/page-policy.ts` (Astro) or `lib/page-policy.mjs` (Next.js) so images load from the API's origin.

  `nymbal import`: of two products whose slugs clash, the first in WooCommerce keeps the slug.

- c9fe50b: Set `NYMBAL_ORIGIN_SECRET` and the API answers only requests that carry it in `X-Nymbal-Origin`, so traffic must cross your CDN (`/health`, `/ready` and the same machine excepted).
  With Cloudflare, `nymbal security:apply` creates it, adds the header at the edge and reads `CF-Connecting-IP`; add Zone › Transform Rules › Edit to an existing token, as every `security:*` command now reads that phase.
- ec1e87b: Breaking for new stores: both storefront templates send a content security policy (`pagePolicy` in `lib/page-policy`), which refuses framing the store, http images and any third-party script, font, pixel, browser-side call or form target (analytics, chat, Google Fonts) until you add it there. `nymbal start` adds HSTS (https only), `nosniff`, `X-Frame-Options`, a `Referrer-Policy` and a minimal policy to any page that sets none.
  The shopper's access token now stays in page memory: `client.auth.restore()` brings the session back from the refresh cookie on each page load, guests send nothing, and requests made meanwhile wait for it. A token an earlier version left in `localStorage` is removed and its shopper stays signed in.
  A client built on `@nymbalhq/sdk/core`, as the Astro template's is, calls `resumeSession(client)` from `@nymbalhq/sdk/core` once per page load before its first request; a store that keeps its own older `lib/client.ts` must add it.
- b8d68df: `nymbal preview --lighthouse` builds your storefront for production and compares Lighthouse scores (median of `--lighthouse-runs`, default 3) of your WooCommerce home, a product and a category with the same pages in the preview, in a `## Lighthouse` section of the report. Install `lighthouse@^12` in the project, or point `NYMBAL_LIGHTHOUSE_CLI` at one; Chrome is needed.
- c52ac10: Failed logins for an email from other addresses no longer lock its owner out (each address still is); checkouts behind one address count per cart, up to 300 a minute per address; no-JS order and alert requests sent through `nymbal start` count against the shopper, except across several API processes, where they share the storefront's.
  `create-nymbal-app` asks for the admin email (`--admin-email` with `--yes`) and otherwise draws a random one.
- 1a5b417: Breaking: `http.trustProxy` and `NYMBAL_TRUST_PROXY_HOPS` are removed; list the proxies in front in `NYMBAL_TRUSTED_PROXIES` (default `loopback`; `uniquelocal` on Fly and Railway, which `nymbal deploy` now sets). `X-Forwarded-For` counts only from a listed proxy, and `NYMBAL_CLIENT_IP_HEADER` reads one header such as `True-Client-IP` from them.
  `nymbal deploy nginx|apache|caddy` writes a web server config for your own server.
  `createHttpServer` takes `network: app.network`; a security adapter may offer these values through `network()`.

### Patch Changes

- 366760e: `nymbal add` run again after you added your own key beside the block a recipe wrote is a no-op, not a conflict.
- 366760e: `nymbal add` checks the edited config with every `.env` value applied, as `nymbal dev` loads them, so a bad value read through `envNumber()` or `process.env` is caught before the config is written.
- d2277af: `nymbal import` names each product image it could not bring over, with why (an HTTP status, a timeout, an unsupported type or a refused address), under "Media" in the migration report, and still imports the product with its other images. The report groups errors and review items by phase with counts, and the summary says "AI enrichment: off" when no AI provider is set.
- 2be0e86: `nymbal import --gdpr` keeps no buyer's name, email, phone, street, postcode or note on imported orders, and no import emails your customers. Imported orders keep their variant, line tax, fees and partial refunds, in the order currency's own minor units.
  A stopped import run again holds each order once and its progress ends at n/n; `--entities orders` after `--entities products` imports the orders. `customer.created.v1` gains `origin: 'import'`.
- 853d563: Every package has a README on npm. `nymbal mcp` now passes on the name and version of the MCP host that connected, so proposals, carts and orders record that agent rather than a generic client.
  `create-nymbal-app` ends by naming where to report a problem.
- ac55979: With the default JWT secret, `nymbal dev` listens on 127.0.0.1 only, and a custom server (`createApp` plus its own adapter) on a non-loopback host now throws `config.default_jwt_secret_exposed` outside production too: set `NYMBAL_JWT_SECRET`.
  Cookies are `Secure` exactly when the public URL (`NYMBAL_PUBLIC_URL`, else `store.url`) is https; descriptions are stored sanitised (one saved before this version is not rewritten: re-save any that came from an untrusted source); a rotated refresh token replayed after 30 s signs its customer out everywhere; a 500 no longer shows a driver's message.
  The WooCommerce importer fetches images only over http(s) from public addresses or the store's own host, and stores only image types.
- Updated dependencies [0700627]
- Updated dependencies [37d8f4a]
- Updated dependencies [86ad196]
- Updated dependencies [07ff236]
- Updated dependencies [040f754]
- Updated dependencies [2778182]
- Updated dependencies [00c2f07]
- Updated dependencies [7cb17f1]
- Updated dependencies [5d95ad2]
- Updated dependencies [5240c52]
- Updated dependencies [d441055]
- Updated dependencies [061bc68]
- Updated dependencies [12e3285]
- Updated dependencies [9d42cd4]
- Updated dependencies [07ff236]
- Updated dependencies [7a136c9]
- Updated dependencies [7a136c9]
- Updated dependencies [07ff236]
- Updated dependencies [040f754]
- Updated dependencies [a4a8db6]
- Updated dependencies [366760e]
- Updated dependencies [424c8f0]
- Updated dependencies [2efa507]
- Updated dependencies [a8cca3d]
- Updated dependencies [d2277af]
- Updated dependencies [2be0e86]
- Updated dependencies [2fbb296]
- Updated dependencies [0a940fa]
- Updated dependencies [73c9738]
- Updated dependencies [454e12a]
- Updated dependencies [c9fe50b]
- Updated dependencies [853d563]
- Updated dependencies [ec1e87b]
- Updated dependencies [b8d68df]
- Updated dependencies [c52ac10]
- Updated dependencies [13a6b2d]
- Updated dependencies [41ef49d]
- Updated dependencies [f2c9a19]
- Updated dependencies [ac55979]
- Updated dependencies [07ff236]
- Updated dependencies [402a5d1]
- Updated dependencies [2778182]
- Updated dependencies [1a5b417]
  - @nymbalhq/platform@1.6.0
  - @nymbalhq/config@1.6.0
  - @nymbalhq/types@1.6.0
  - @nymbalhq/http@1.6.0
  - @nymbalhq/admin@1.6.0
  - @nymbalhq/importers@0.4.0

## 1.5.0

### Minor Changes

- 6c85536: Adapters are named by slot: `@nymbalhq/payments-stripe` (renamed from `@nymbalhq/adapter-stripe`), `@nymbalhq/email-smtp`
  (from `@nymbalhq/adapter-smtp`), `@nymbalhq/ai-anthropic` (from `@nymbalhq/adapter-anthropic`), `@nymbalhq/document-store-redis`
  (from `@nymbalhq/doc-store-redis`) and `@nymbalhq/document-store-postgres-jsonb` (from `@nymbalhq/doc-store-postgres-jsonb`).
  Breaking: replace each old name with its new one in your store's `package.json`; the old names are not loaded.
- f05e635: Any provider name loads `@nymbalhq/<slot>-<provider>`, or the package its block names with `package:` (`security`
  too), so a third-party adapter needs no Nymbal release; a mistyped provider gets "did you mean", not an install line.
  Breaking: write `documentStore: { provider: 'redis' }` for `documentStore: 'redis'`, and the same for `eventBus` and
  `media`.
  Breaking: `@nymbalhq/config` `KNOWN_INFRASTRUCTURE` is now `ADAPTER_CATALOGUE` and `COMMAND_STORES`; `@nymbalhq/platform`
  `PROVIDER_PACKAGES` and `importProviderPackage` are now `resolveChoice` and `importAdapterModule`; error code
  `config.security_adapter_unknown` is now `adapter.provider_unknown`.
- bb453b8: New `algolia` search provider (`@nymbalhq/search-algolia`, `nymbal add algolia`), matching as native search does. Fill
  it once with `nymbal replay --to search`. A restart no longer rebuilds a search index that lives in a package.
- 5db4e1b: `nymbal build --image` builds your store into one container image; `nymbal start` runs it in production on one port
  (`PORT`, with `NYMBAL_PUBLIC_URL` set), answers `/ready` and drains on SIGTERM; `nymbal deploy fly|railway --dry-run`
  writes `fly.toml` or `railway.json` and prints the deploy steps. New Astro stores read `NYMBAL_API_URL` at run time.
- 39c852e: Commands print slots in kebab case (`document-store`, `event-bus`): doctor's checks, `nymbal dev` and `config:validate`; `test:contracts --slot` accepts either spelling.
  Breaking: a script reading `nymbal doctor --json` matches `primitive document-store` and `primitive event-bus` (and the same for `package`) now, in place of the camelCase names; `config:validate`'s summary says `command store:` in place of `commandStore:`.
- ca1a5f6: A new store runs in production with no config edit: `NYMBAL_JWT_SECRET` (written into `.env` by `create-nymbal-app`,
  set as a platform secret by `nymbal deploy`) signs tokens when the config names no `security.auth.jwtSecret`.
  `http.trustProxy` takes a hop count, and `NYMBAL_TRUST_PROXY_HOPS` sets it at run time (the deploy recipes set 1), so
  rate limits key on the shopper behind the platform's proxy, not on the proxy or a forged `X-Forwarded-For`.
  Breaking: `registerAllRoutes` needs `jwtSecret` (`resolveAuthSecret(config, process.env).secret`).
- bd75679: `nymbal add redis` and the other recipes work as before. `nymbal add <slot> <provider>` (as in `nymbal add media s3`)
  sets one slot, and `nymbal add <package>` adds a third-party adapter. Slots are named in kebab case (`document-store`).

### Patch Changes

- Updated dependencies [6c85536]
- Updated dependencies [f05e635]
- Updated dependencies [d2513b9]
- Updated dependencies [0b51500]
- Updated dependencies [0b51500]
- Updated dependencies [bb453b8]
- Updated dependencies [5db4e1b]
- Updated dependencies [39c852e]
- Updated dependencies [eed87ad]
- Updated dependencies [59e1639]
- Updated dependencies [965b85a]
- Updated dependencies [ca1a5f6]
- Updated dependencies [95dad2e]
- Updated dependencies [733d4b1]
- Updated dependencies [c778b26]
- Updated dependencies [0b51500]
- Updated dependencies [86724f2]
- Updated dependencies [a67f867]
- Updated dependencies [ab6c631]
- Updated dependencies [d9c8c5a]
- Updated dependencies [d0b44ed]
  - @nymbalhq/platform@1.5.0
  - @nymbalhq/config@1.5.0
  - @nymbalhq/types@1.5.0
  - @nymbalhq/admin@1.5.0
  - @nymbalhq/http@1.5.0
  - @nymbalhq/importers@0.3.4

## 1.4.0

### Minor Changes

- d724fd2: Breaking in effect for your own handlers: a named handler that throws is now retried, up to five times over about 2.5 minutes, before its event is dead, so make it idempotent (for example with `withIdempotency`). `createApp` takes `relay` options for the attempts and the delay.
  Migration `0015` adds `events.retry_at`. `nymbal doctor` lists dead events, and `nymbal events query --json` prints `attempts` and `deadAt`.
- 75989c8: Home and product pages show the shopper's recently viewed products with the new `nymbal-recently-viewed` element (`RecentlyViewed` in React, `client.recentlyViewed` in the SDK), kept under an HttpOnly `nymbal.visitor` cookie and moved to the customer at sign-in. `POST` and `GET /api/recently-viewed` have a built-in rate limit of 600 a minute per IP, which `security.rateLimit['/api/recently-viewed']` replaces; `nymbal replay --to recently-viewed` rebuilds the lists from the events log.

### Patch Changes

- Updated dependencies [157e040]
- Updated dependencies [8e06b03]
- Updated dependencies [8e06b03]
- Updated dependencies [295dab6]
- Updated dependencies [d724fd2]
- Updated dependencies [d724fd2]
- Updated dependencies [63ede12]
- Updated dependencies [6f73872]
- Updated dependencies [ff6559d]
- Updated dependencies [8e06b03]
- Updated dependencies [75989c8]
- Updated dependencies [d546cd3]
- Updated dependencies [d546cd3]
- Updated dependencies [dbf1425]
- Updated dependencies [ea1926d]
- Updated dependencies [c8588b2]
  - @nymbalhq/admin@1.4.0
  - @nymbalhq/platform@1.4.0
  - @nymbalhq/types@1.4.0
  - @nymbalhq/http@1.4.0
  - @nymbalhq/importers@0.3.3
  - @nymbalhq/config@1.4.0

## 1.3.0

### Patch Changes

- Updated dependencies [0cfbcf2]
  - @nymbalhq/platform@1.3.0
  - @nymbalhq/types@1.3.0
  - @nymbalhq/admin@1.3.0
  - @nymbalhq/importers@0.3.2
  - @nymbalhq/config@1.3.0
  - @nymbalhq/http@1.3.0

## 1.2.0

- `nymbal audit export` and `nymbal events query|tail` read the store without changing it; `nymbal replay --to <model>`
  rebuilds a read model from the tables.
- `nymbal add cloudflare` and `nymbal security:plan|apply|drift|inspect` manage a Cloudflare zone's rules.
- `nymbal test:contracts --package <pkg>` certifies a third-party adapter against the published suites.
- `nymbal secrets rotate` and `nymbal secrets clear` manage the keys saved in the admin's Settings. `nymbal add stripe`
  no longer writes the Stripe secrets into the config.

## 1.1.0

- `nymbal dev` starts quietly with a one-screen summary (`--verbose` for debug logs).
- `nymbal doctor [--json]` checks the config, packages, command store, migrations, slots and primitives without changing
  anything.
- `nymbal add redis|postgres|s3|stripe` installs a service's packages and edits `nymbal.config.ts` and `.env.example`
  for it.
- `nymbal dev` passes the config's `adapters` export to the store, so a `custom` slot runs.
- `nymbal import` writes product images to the store's media storage.

## 1.0.0

- `nymbal dev` shuts down within 3 s, even with the admin open, and takes `--port <n>`.

## 0.2.0

- First release under `@nymbalhq`, as `nymbal`.
- `nymbal dev` serves the admin at `/admin/`.
- `nymbal seed` migrates first and is safe to run twice; every command loads the project's `.env`.
- `nymbal dev` keeps Astro 7 in the foreground (`--ignore-lock`).
