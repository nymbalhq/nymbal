---
title: Deploying
description: The production image, nymbal start, the Fly and Railway recipes, and running behind a proxy.
---

In production a store is one container: `nymbal start` serves the API, the admin and the storefront on one port.
The [quickstart](../quickstart/) runs that container on your machine; a hosting platform runs the same image.

## Before the first deploy

`nymbal start` refuses two development defaults: the stub payments provider, which verifies no webhook signature, and
the default JWT secret, which the `.env` that `create-nymbal-app` writes already replaces. Add a real payments
provider, and Postgres so the store's data outlives the container when a deploy replaces it:

```sh
npx nymbal add stripe
npx nymbal add postgres
```

## The image

```sh
npx nymbal build --image
```

This writes a `Dockerfile` and a `.dockerignore` (when your project has none; edit them freely afterwards) and builds
the image: installed from your lockfile with the package manager your project records, built, and run as a non-root
user with `nymbal start` as its command. `--tag` names the image; arguments after `--` go to `docker build`.

## `nymbal start`

`nymbal start` checks its environment before it serves and lists every problem at once:

| Variable                                                               | When                                                                   |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `NYMBAL_PUBLIC_URL`                                                    | Always: the store's public origin, such as `https://shop.example.com`. |
| `NYMBAL_SECRETS_KEY`, `NYMBAL_JWT_SECRET`                              | Always: from your `.env`.                                              |
| `DATABASE_URL`                                                         | On Postgres.                                                           |
| `REDIS_URL`                                                            | On the Redis document store or event bus.                              |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PUBLISHABLE_KEY` | On Stripe.                                                             |
| `NYMBAL_ORIGIN_SECRET`                                                 | Optional: requests must cross your CDN ([below](#behind-cloudflare)).  |
| `PORT`                                                                 | Optional: the port to listen on (default 3001).                        |

Run `nymbal migrate` (and, for demo content, `nymbal seed`) against the database before the first start, or start with
`--migrate` on a single host. `nymbal seed` also creates the first admin: set `NYMBAL_ADMIN_EMAIL` and
`NYMBAL_ADMIN_PASSWORD` on the host before you run it, since with `NODE_ENV=production`, or a `NYMBAL_PUBLIC_URL` on a
host other than this machine, it refuses to run without a password of your own. `GET /ready` answers 200 while the store
takes traffic, and 503 while it drains or a store it depends on is down. On `SIGTERM` the store stops taking new
requests, finishes the ones in flight, and exits 0.

## Fly and Railway

```sh
npx nymbal deploy fly --dry-run
npx nymbal deploy railway --dry-run
```

Each writes the platform's file (`fly.toml` or `railway.json`: the Dockerfile build, a migrate step before each
release, the `/ready` health check, the drain time) and prints the steps it would run: the app, its Postgres and Redis,
the secrets and the admin's email and password from your `.env`, and the deploy. Without `--dry-run` it runs them with
`flyctl` or `railway`, which must be installed and logged in. Set your Stripe keys on the platform yourself, as its
secrets.

## Behind a proxy

The API believes a forwarded client address (`X-Forwarded-For`) only when the connection comes from a proxy listed in
`NYMBAL_TRUSTED_PROXIES` (or `http.trustedProxies`): comma-separated `loopback`, `linklocal`, `uniquelocal`, addresses
or CIDRs, `loopback` by default. From any other address the connection's own address stands, and the first such request
logs a warning naming the address and the value to set. The Fly and Railway recipes set `uniquelocal`, where their
proxies connect from. `nymbal doctor` warns when the list is the default and `NYMBAL_PUBLIC_URL` is public: behind a
platform proxy every shopper would share one rate-limit bucket. A list holding every address (`0.0.0.0/0`) is refused.

A CDN that sends the client in one header (Cloudflare's `CF-Connecting-IP`, Akamai's `True-Client-IP`) can be read
with `NYMBAL_CLIENT_IP_HEADER` (or `http.clientIpHeader`), only from listed proxies. Use it only when every request to
the listed proxy passes through the CDN: a client that reaches the origin directly could set it.

## Behind Cloudflare

Set `NYMBAL_ORIGIN_SECRET` and the API answers only requests that carry it in `X-Nymbal-Origin`
(`security.originLock.header`): anything else is `403 origin_locked`, before the rate limiter sees it. `/health`,
`/ready` and requests from the same machine stay open. With the Cloudflare adapter the API reads each shopper's address
from `CF-Connecting-IP` on those requests, so no proxy list is needed.

Point your domain through Cloudflare (proxied) and set `NYMBAL_PUBLIC_URL` in `.env` to it before the first deploy:
the lock refuses the platform's own host (`*.fly.dev`, `*.railway.app`), so `nymbal deploy fly` and `railway` refuse
it too. Give webhook providers and a storefront hosted elsewhere the same domain. Then, rule first and secret second:

```sh
npx nymbal security:apply
npx nymbal deploy fly
```

The first `security:apply` creates `NYMBAL_ORIGIN_SECRET` in `.env` once the zone holds the rule that sends it, and
prints the command that sets it on the host; the deploy steps set it from `.env`. The API token needs
Zone › Transform Rules › Edit beside its other scopes. `nymbal doctor` is down when the secret is set and the zone
does not send it.

- **Locked out** (every request 403): unset `NYMBAL_ORIGIN_SECRET` on the host and restart, then run
  `security:apply` again. On a second machine whose `.env` lacks the secret, `security:apply` refuses rather than
  replace the zone's; `npx nymbal security:apply --adopt-origin-secret` copies the zone's into `.env`, and
  `npx nymbal security:apply --new-origin-secret` replaces a compromised one (the host refuses traffic until it has the
  new value).
- **Rotating**: make `new` with `openssl rand -base64 32`, set the host to `new,old` and restart, run `security:apply`
  with `NYMBAL_ORIGIN_SECRET=new,old` (the edge now sends `new`), then set the host to `new`.

On your own server the web server is the lock instead: on a Cloudflare store `nymbal deploy nginx` admits only
Cloudflare's published ranges (below). The secret is harmless there, and makes the doctor line ok.

Anyone with Transform Rules read access on the zone can read the secret.

## On your own server

```sh
npx nymbal deploy nginx
npx nymbal deploy apache
npx nymbal deploy caddy
```

Each writes a web server config (`deploy/nginx.conf`, `deploy/apache.conf` or `deploy/Caddyfile`) for the host in
`NYMBAL_PUBLIC_URL` and the API on `127.0.0.1:<PORT>`, and prints the steps to install it; it runs nothing. The config
serves TLS (Let's Encrypt through certbot for nginx and Apache, automatic for Caddy), redirects http to https,
compresses JSON and text but never the admin assistant's stream, caches nothing, and overwrites `X-Forwarded-For`,
`X-Real-IP` and `X-Forwarded-Proto` with what the web server saw, so the API keeps the `loopback` default. Behind a
CDN, `--real-ip-from <ranges>` and `--real-ip-header <name>` let the web server take the client from the CDN's header.
On a Cloudflare store the config admits only Cloudflare's published ranges, judged on the connection's own address, and
reads `CF-Connecting-IP` from them; the steps name the snapshot's date, and `nymbal security:drift` notes when
Cloudflare's ranges have changed since, so the file needs writing again with an updated adapter.

## Heartbeat

`nymbal heartbeat` checks, once per run, that the store can take an order and that your payments provider can take
money. Turn on `features.heartbeat` and set `heartbeat.store.email` (an address no shopper uses) and
`heartbeat.store.address`, then restart the store: the server reads the config when it starts. A checkout with that
exact address is placed and cancelled at once, never charged, takes no stock, and is left out of the admin's orders,
dashboard and search (`?source=synthetic` lists them).

With `heartbeat.card.customer` and `heartbeat.card.paymentMethod` set, each run also charges that saved card
`heartbeat.card.amountMinor` (100 by default, in the store's currency) and refunds it in full. On Stripe, use a card
kept for this: create a customer, attach the card to it, and copy the `cus_…` and `pm_…` ids from the dashboard.

Where your payments provider delivers webhooks (Stripe does), each run also asks it about the store's pending
orders: the ones created 15 minutes to 24 hours ago, newest 50 first, and every order an earlier run found paid or
could not ask about. An order the provider has been paid for and the store still holds as pending fails the run with
`webhook_silent`: the shopper was charged, but the webhook that confirms the order did not arrive or was not applied.
Fix the webhook endpoint, then replay the events from the provider's dashboard. If an order's history reads "captured
payment not applied", refund it at the provider, then cancel the order. The run keeps failing until every order it named is no
longer pending, or the provider says it is not paid: an order growing old does not clear it. A provider that cannot be
asked within 30 s fails the run as well, raised as a warning; an order the provider will never know (one taken on keys
you have since replaced) keeps it failing until you cancel the order. While one paid order keeps the alert firing, a
further one is pushed too, at most once in six hours: the push lists every paid order, and the mail names the five
newest and counts the rest.
Set `heartbeat.webhooks: false` to turn the check off.

Run it on the store's host, from the project directory, with the server's environment (its `.env` or your host's
variables), so it reaches the API on `127.0.0.1` and charges with the server's keys. Run it once by hand first:

```sh
npx nymbal heartbeat
```

Then run it hourly from cron:

```
0 * * * * cd /srv/shop && npx nymbal heartbeat
```

Each check prints one line, on stderr when it failed, so cron mails you the failures. The exit status is 0 when every
check passed, 1 when one failed (the line names the step, or a declined card, a refused key or an unreachable
provider), and 2 when the heartbeat is misconfigured, or the store did not recognise the heartbeat address and placed a
real order: the line names that order, for you to cancel or refund in the admin.

Run cron as the user the server runs as: each run writes its checks to the store's database, and a `-wal` or `-shm`
file left owned by root stops a SQLite store.

The admin's Heartbeat page (`g h`) lists each check with its last result, the recorded runs with the order each placed,
and the notifications the store raised with whether each reached anybody. Its "Send a test notification" button sends
one to every configured channel and shows, per channel, whether it arrived. The test raises no alert and is not
listed under the page's notifications; the Activity log records that it was sent.

### Being told

Each run records what it found and tells `commerce.notifications` when a check starts failing and once when it
recovers, so you hear of an outage without reading cron mail. A push that does not arrive is retried by the running
store; when the database is down too, the run pushes on its own every time, marked `data.recorded: false`. A
`heartbeat.webhooks` push carries `data.subjects`, a JSON array, as a string, of every order the alert has named since
it began firing.

```ts
notifications: {
  provider: 'webhook',
  config: { url: 'https://ops.example/hooks/nymbal' },
  email: ['owner@shop.example'],
},
```

Keep the webhook's secret in the environment, `NYMBAL_NOTIFICATIONS_SECRET` (or `config.secret`), so a run can sign
while the database is down. Each push is a `POST` of `{ notification, store }` with these headers:

- `x-nymbal-signature: t=<unix seconds>,v1=<hex>`: `v1` is HMAC-SHA256 of `<t>.<raw body>` under the secret. Check
  it over the raw bytes, and refuse a `t` older than five minutes; on Node,
  `verifyNotificationSignature(secret, header, rawBody)` from `@nymbalhq/platform` does both.
- `x-nymbal-delivery`: the notification's id, the same on every retry. Drop one you have seen.
- `x-nymbal-event: notification.raised`.

Any 2xx is delivered; 408, 429, 5xx and no answer within `config.timeoutMs` (10 s) are tried again, up to six
times; any other answer is not. Order what you receive by `notification.occurredAt`: a retry can land after a later
notification of the same key.
