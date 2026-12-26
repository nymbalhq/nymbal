---
title: Agents
description: MCP, the Universal Commerce Protocol, and proposals an admin approves.
---

A Nymbal store is ready for AI agents without a plugin. Shopping agents can browse and buy; admin agents can read and
change the catalogue and orders, with your approval.

## MCP

The store serves its tools at `POST /api/mcp` (Streamable HTTP). Which tools an agent sees depends on who it signs in
as: an anonymous agent gets the shopper's tools (products, search, reviews, cart, checkout), an admin's token adds the
admin's. Every tool is an API route, held to that route's rate limits.

An MCP host that launches stdio servers connects through `nymbal mcp`, which signs in and forwards every call to the
store:

```sh
NYMBAL_MCP_URL=http://localhost:8080/api/mcp npx nymbal mcp tools
```

| Variable                                  | What                                                                                     |
| ----------------------------------------- | ---------------------------------------------------------------------------------------- |
| `NYMBAL_MCP_URL`                          | The store's endpoint (default: `http://localhost:<http.port>/api/mcp` from your config). |
| `NYMBAL_MCP_EMAIL`, `NYMBAL_MCP_PASSWORD` | Sign in as this user, and sign in again before the token lapses.                         |
| `NYMBAL_MCP_TOKEN`                        | Or a bearer the store signed.                                                            |

The [quickstart](../quickstart/#3-connect-an-agent) shows a host's config. A request from a browser origin outside
`http.cors.allowedOrigins` is refused.

A tool whose route answers a list answers `{ items }` with the route's paging beside them: `admin_orders_list`
answers `total`, the number of orders every filter matches, and `admin_activity_list` and `orders_list` answer
`nextCursor`. `admin_orders_list` filters by `status`, where the goods are, by `payment` (`unpaid`, `paid`,
`partially_refunded` or `refunded`), which a refund changes and `status` never does, by `postcode`, the start of the
shipping postcode with case and spaces ignored (`SW1` matches `SW1A 1AA` and `SW10 9AB`), and by `country`, the
shipping country's two-letter ISO code (`UK` is read as `GB`); a store whose orders hold country names instead of
codes, as an import may leave them, matches none.

Discount codes go on a cart with `cart_addCode { cart, code }` and come off with `cart_removeCode { cart, code }`, the
cart's handle from `cart_addItem` or `cart_get`; each answers the cart with its `totals` and, in `promotions.codes`, what
the store said of each code (`accepted`, `rejected` with a `reason`, or `pending` while it cannot check codes). Without
a handle they answer `cart.missing`. The admin's assistant is not offered them.

### Customer details agents are not sent

An admin agent's tool results carry no customer email, phone, street line or postcode, over `POST /api/mcp` and
`nymbal mcp` alike. `agents.mcp.withhold` lists the fields withheld: any of `email`, `phone`, `address` (street lines),
`postcode` and `name` (first and last names). The default is `['email', 'phone', 'address', 'postcode']`, the fields
the admin's assistant masks by default: names are sent.

A result that lost a value names its kind in `withheld` (`withheld: ['email', 'address']`), so an agent can tell a
withheld email from a missing one. Emails and phones typed into text, such as an order note or a proposal's reason, are
replaced with `[email withheld]` and `[phone withheld]`. A street line or postcode typed into a note is replaced only
where it repeats a value the same result withheld; other addresses typed into notes are not detected.

Search matches a withheld email or name only whole, so part of one cannot spell it out: `admin_customers_list q`,
`admin_search q` and `admin_orders_list q` and `customer` find by an email only when the term, trimmed and in any case,
is the whole address, and by a withheld name only when it is the whole first name, last name or both. An answer
narrowed so says `wholeMatchOnly: ['email']`. An agent given an address can still find its customer, and so can confirm
that an address is a customer's. The `postcode` filter still matches the start, so an agent can list an area's orders
and, with enough calls, work out an order's whole postcode. A `withhold` without a field restores part matches for it.

```ts
agents: {
  mcp: { withhold: [] },
},
```

`withhold: []` sends every field as the admin API answers it.

Only admin tools are withheld: a shopper's agent still reads its own orders and account in full, and UCP and ACP
checkouts are unchanged. The admin's assistant is not affected by `agents.mcp.withhold`: it still reads each value and
masks it for its provider, as [The assistant and customer data](../assistant-data/) explains. `nymbal doctor` names
both on its `agents` line.

## Proposals and the inbox

By default an agent's admin write does not run. It answers `status: proposed` and waits in the admin's **Inbox**
(`/admin/inbox`) until someone approves it, when it runs as that person, or rejects it. Every proposal is recorded with the agent's name and version, whatever is decided.

```ts
agents: {
  mcp: { enabled: true, writes: 'proposal' },
  autoApprove: [],
},
```

`writes: 'apply'` approves every command at the call. `autoApprove` lists commands that run at once under
`proposal`; a command that moves money (a refund, say) cannot be listed. Carts and orders an agent opened record it as
their source, and the admin's Agents tile counts them.
An `idempotencyKey` used again on the same tool with other arguments is refused, and nothing is changed. A write
waiting in the Inbox is never run by a policy, even when an agent asks for it again under its key.

Each card in the Inbox says what the write does ("Delete product and its variants") and names its record as the store
holds it when the Inbox is read: a product's name and status, an order's number, payment and total, a customer's name
and email, or that the record is no longer in the store. A proposal keeps only the arguments its tool takes; the agent's
answer lists any others under `ignored`. A client's name is kept to 64 characters of visible letters, digits, spaces and
`. _ - / + @ : ( )`, and its version to 32. `admin_proposals_list` and `admin_proposals_get` carry the same `action`
and `target`, with a customer's details withheld as in any other answer.

The admin's own assistant (**Ask**) proposes its writes the same way. A write it asks for after reading any tool
result, or in a follow-up message, always waits in the Inbox, whatever `autoApprove` lists, so text a shopper wrote (a
review, an order note) cannot make it change the store. The exception is your own first message: a command listed in
`autoApprove` that Ask requests in its first reply applies at once, with no person involved, so a customer's detail you
pasted into that message can reach a public field such as a product description. [The assistant and customer
data](../assistant-data/) says what it sends to your AI provider.

In one message Ask makes at most three deletions, archives, cancellations or refunds, does not carry out such a change
to many records at once, and is not offered the store's settings.

## Night shift guidance

When the store has an AI provider (`commerce.ai`) whose adapter can call tools, the night shift asks it what you might
do about each new insight on searches that found nothing, paid orders or checkouts, and refunds. Stock and store health
insights are never sent. Under the insight's sentence in the Inbox you then see a few sentences headed "Suggested next
step · written by AI".

The provider is sent the insight's sentence and figures, and what the read tools answer when it asks: the same reads
Ask makes, without the ones that carry a customer's email, phone or address. It is offered no tool that changes
anything. Text that quotes a figure the store did not give it, or runs past 600 characters, is not shown: the card
says the guidance was withheld.

At most `nightShift.ai.maxInsightsPerNight` insights a night are sent, 5 by default, up to 20; 0 turns guidance off.

```ts
nightShift: { ai: { maxInsightsPerNight: 5 } },
```

`nymbal eval night-shift` scores the guidance on six seeded cases with your provider, each on a throwaway store;
`--only <ids>` runs some of them.

## Content role

The content role reviews your products' SEO titles and descriptions, then your categories' SEO copy and buying guides,
once a week, on Monday's night shift, and proposes new copy for the Inbox. It is off until you turn it on, and needs an
AI provider (`commerce.ai`) and the night shift.

```ts
agents: {
  roles: {
    content: {
      enabled: true,
      schedule: 'weekly', // or 'daily'
      fields: ['seoTitle', 'seoDescription'],
      prompt: 'Warm and plain; British spelling.', // your voice, added to the role's instructions
      maxProducts: 20,
      maxTokensPerRun: 100_000,
      categoryFields: ['seoTitle', 'seoDescription', 'guide'], // [] turns the category review off
      maxCategories: 5,
    },
  },
},
```

It picks up to `maxProducts` active products whose declared fields are blank, too long, a title without the product's
name, or a description under 70 characters, both blank first, oldest first. A product with only a name is left out
until it gains a description, options or a shown attribute. For each it sends the model what the shop shows: name,
description, short description, variant names and options, the attributes shown on the product page or used for
variations, and the current SEO fields. The model is offered no tools and never writes to a product.

Each answer is checked before you see it. A title is at most 60 characters and holds the product name (its first three
words when the name is longer); a description is 70 to 155. No emoji, markup, line breaks, all-caps words the product
does not use, words repeated three times, or stock phrases such as "look no further". The claim guard withholds an
answer naming a material, origin, certification, number, superlative, guarantee or free offer your product's own text
does not state ("organic" for a cotton tee, "Italian" for a bag that names no country). The claim words are English: an
answer in another language is checked only where it uses them.

An answer that passes waits in the Inbox as a proposal by "the content role" until you approve it, whatever
`agents.autoApprove` or `agents.mcp.writes` say. A withheld answer, or one the model skipped, is in the Inbox's decided
list as rejected by `policy agents.roles.content`, with the reason. Each product version is asked about once: it is
asked again only after it changes, and not while one of the role's proposals for it still waits. Withheld answers, the
token cap and a provider failure appear in the morning's insights.

A run makes one request per product, at most 512 tokens out each, and stops at the first request after
`maxTokensPerRun` (about 2,000 tokens a product). Once approved, `seoTitle` is the product page's whole `<title>` and
`seoDescription` its meta description; a blank field keeps the default. A WooCommerce delta import rewrites `seoTitle`
and `seoDescription` on every product but those whose import copy was approved, so a title the role proposed lasts
until the next delta. The role does not ask about a product whose import copy is still waiting.

After the products, the same night, it reviews up to `maxCategories` categories, blank ones first, then by position. A
category is asked only for those of `categoryFields` that need it: an SEO title or description as a product's would, a
buying guide only when it is blank, so copy that passes, a guide you wrote included, is never replaced. A guide is asked
for only when at least three of the category's active products have something to write from, and a category with none
is left out. The request holds the category's name, description and the current value of each asked field, and for up
to twelve of its products, oldest first, what the shop shows of them, their short description and description cut
together at 300 characters. A category is asked again only when that text changes: a price or stock change, or an edit
past those 300 characters, asks nothing. An answered guide is 400 to 2400 characters in 2 to 8 paragraphs separated by
a blank line, holds the category name, and has no link, no price and no web or email address its products' text does not state; it passes the same style rules and claim guard as
a title, line breaks and repeated words aside. An approved proposal applies through `admin_categories_update`; a
production Next store shows the change within its catalogue cache time for categories (six hours unless
`NYMBAL_CATALOG_REVALIDATE_S` says otherwise). The category review starts from the tokens the products used and is not
run when the product review stopped at the cap or on a provider failure.

`nymbal eval content` scores the role on fourteen seeded cases with your provider, on a throwaway store; `--only <ids>`
runs some of them.

## UCP

The store publishes a Universal Commerce Protocol profile at `/.well-known/ucp`, and its UCP tools at
`POST /api/ucp/mcp`, so an agent that speaks UCP can check out. A UCP checkout names your legal pages:

```ts
agents: {
  ucp: { enabled: true, links: [
  { type: 'privacy_policy', url: 'https://example.com/privacy' },
  { type: 'terms_of_service', url: 'https://example.com/terms' },
] },
},
```

`nymbal doctor` warns when UCP checkout has no privacy or terms link, or the public URL is plain http.

A UCP checkout takes no code itself; its totals carry the cart's discount (a negative `discount` entry) once the
handed-over buyer, or an MCP agent with the cart's handle, adds one.

## ACP (beta)

With `agents.acp` on, a shopping agent holding one of the store's keys buys over the Agentic Commerce Protocol
(2026-04-17) at `/api/acp`: it reads the product feed (`GET /api/acp/feed`), opens and updates a checkout session, and
completes it with a delegated payment token (a Stripe Shared Payment Token), which the store charges through its
payments provider. The order is the one the storefront's checkout makes. It is off by default. Give each assistant its
own key, by name:

```ts
import { env } from '@nymbalhq/config'

agents: {
  acp: {
    enabled: true,
    keys: [
      { name: 'muse', key: env('NYMBAL_ACP_API_KEY_MUSE') },
      { name: 'dots', key: env('NYMBAL_ACP_API_KEY_DOTS') },
    ],
    links: [{ type: 'terms_of_use', url: 'https://example.com/terms' }],
  },
},
```

Each key is at least 32 characters (`openssl rand -base64 32`), and no two entries share a name or a key. A name is a
lower-case letter or digit followed by up to 39 of `a-z`, `0-9`, `.`, `_` and `-`. Keep `_API_KEY` in the variable's
name and `nymbal doctor` never prints its value. The store refuses to start with ACP on and no key, or on a payments
provider that cannot charge a delegated token (Stripe can).

What each name records:

- The activity log's actor is `acp:<name>` of the key that sent the request (filter it with `?actor=acp:muse`). Only a
  request under that key writes it, so it is the record of which assistant acted.
- The cart and order carry the source `agent:<name>` of the key that opened the session. It is a label, not proof: a
  UCP caller can name itself the same.
- A replayed `Idempotency-Key` answers only the key that sent it first.

Removing an entry and restarting revokes that assistant alone. A name reused for a new key takes over the old key's
actor and its stored replays. `nymbal doctor`'s agents line lists the keys by name (`acp keys: muse, dots`), or
`acp off`.

A session takes discount codes as `discounts.codes` (or the deprecated `coupons` when `discounts` is absent), at most
five, each replacing the codes sent before; `[]` clears them. Every session answers `discounts` with the codes held,
`applied` (one entry per code, at the discount it gives) and `rejected` (with a `discount_code_*` reason), and a warning
per rejected code; a rejected code does not stop payment. When codes cannot be checked just now the session is
`not_ready_for_payment` with a message to send `discounts.codes` again.

## Reports

`GET /api/admin/reports` serves the store's daily figures to the admin assistant and MCP (`admin_reports_get`):
sales by day and hour, the funnel, top products, what shoppers searched for and did not find, and stock runway. Viewers
are counted as aggregates; no visitor or customer id is stored in a report.
`admin_insights_list` reads the night shift's open insights, the most serious first; only an admin dismisses one.

## Crawlers

`agents.crawl` sets what `robots.txt`, `llms.txt` and the product feed (`/agents/products.json`) serve, and which AI
crawlers are allowed.
A product's brand and each variant's GTIN (the number under its barcode: UPC, EAN or ISBN-13; an ISBN-10 is not one)
are set in the admin's product form. The product feed and UCP catalogue answers carry the brand as `metadata.brand` and
the GTIN as the variant's `barcodes`, the ACP feed carries the barcodes alone, and the product page's JSON-LD carries
the brand and, for a product with one variant, its `gtin`.
