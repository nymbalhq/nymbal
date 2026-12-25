---
title: Configuration
description: nymbal.config.ts, the .env file beside it, and how to check both.
---

A store has one configuration file, `nymbal.config.ts`, which the CLI, the API and the storefront all read. It is code:
it is built into your production image, so values that differ between machines (keys, URLs, passwords) come from the
environment through `env()`.

```ts
import { defineConfig, env } from '@nymbalhq/config'

export default defineConfig({
  store: {
    name: 'My Store',
    currency: 'GBP',
    locale: 'en-GB',
    timezone: 'Europe/London',
    url: env('NYMBAL_STOREFRONT_URL', 'http://localhost:4321'),
  },
  template: 'astro',
  infrastructure: {
    commandStore: 'sqlite',
    documentStore: { provider: 'in-memory' },
    eventBus: { provider: 'in-process' },
  },
  commerce: { payments: { provider: 'native' } /* … */ },
  http: { adapter: 'fastify', port: 3001 },
  // security, deployment, features, events, agents
})
```

## The sections

| Section                            | What it sets                                                                                                                                                                                                                                                              |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `store`                            | Name, currency, locale, time zone, and the storefront's public URL (order emails link to it).                                                                                                                                                                             |
| `template`                         | `astro` or `nextjs`: which storefront `nymbal dev`, `build` and `start` run.                                                                                                                                                                                              |
| `infrastructure`                   | Where commands and events are kept (`sqlite` or `postgres`), the read-model store, the event bus, media storage.                                                                                                                                                          |
| `commerce`                         | One provider per slot: payments, email, reviews, search, analytics, shipping, tax, notifications, AI.                                                                                                                                                                     |
| `security`                         | Rate limits, bot protection, security headers, CSRF, sign-in token settings, the origin lock's header (`originLock.header`).                                                                                                                                              |
| `http`                             | The API's port, CORS origins, the proxies in front (`trustedProxies`) and a client-address header (`clientIpHeader`).                                                                                                                                                     |
| `agents`                           | MCP and UCP, whether an agent's admin writes apply or wait as proposals, and what crawlers may read. See [Agents](../agents/).                                                                                                                                            |
| `events`, `deployment`, `features` | Event retention and archiving, the deployment strategy, optional features.                                                                                                                                                                                                |
| `heartbeat`                        | What `nymbal heartbeat` checks once `features.heartbeat` is on: the address its store check uses, the saved card it charges and refunds, and `webhooks` (on by default), which asks the payments provider about pending orders. See [Deploying](../deploying/#heartbeat). |
| `nightShift`                       | Whether the nightly look at the store's figures runs (`enabled`, on by default), from what store time (`at`, `'03:00'`), and how many insights a night get AI guidance (`ai.maxInsightsPerNight`, 5; 0 turns it off).                                                     |

`store.timezone` must be an IANA time zone, such as `Europe/London`, `America/New_York` or `UTC`; a name like
`London` or `GMT+1` is refused at startup.

`nightShift` looks at the store's own figures once a night, from `at` in `store.timezone` until midnight, so the
latest `at` is `'22:59'`: variants about to run out, new searches that found nothing, a fall in paid orders or
checkout success, a rise in refunds, and events or proposals that failed. Each finding is kept as an insight with the
figures behind it. Finding them sends nothing out of the store; the admin's Inbox shows them each morning, and a
dismissed one stays quiet for 7 days. With an AI provider set (`commerce.ai`), up to `ai.maxInsightsPerNight` of a
night's search, order and refund insights also get a suggested next step from it: see
[Night shift guidance](../agents/#night-shift-guidance).

`commerce.notifications` is where the store tells you it broke and recovered (today, what `nymbal heartbeat` finds).
Left out, it is `native`: a warning in the store's log. `webhook` posts each notification, signed, to a URL of yours;
`email` lists addresses that get the same through the store's email provider (not the console one, which mails
nobody). See [Deploying](../deploying/#being-told).

```ts
notifications: {
  provider: 'webhook',
  config: { url: 'https://ops.example/hooks/nymbal' }, // the secret from NYMBAL_NOTIFICATIONS_SECRET
  email: ['owner@shop.example'],
},
```

`nymbal add` edits this file for you: `npx nymbal add postgres` sets the command store, `npx nymbal add stripe`
the payments provider, and each lists the variables it needs in `.env.example`. See [Adapters](../adapters/).

## `.env`

`create-nymbal-app` writes `.env` with the first admin's email and password, `NYMBAL_SECRETS_KEY` (encrypts the keys
you save in the admin's Settings) and `NYMBAL_JWT_SECRET` (signs sign-in tokens). Keep it out of version control, and
deploy the last two with your other secrets: losing the first loses the saved keys, and changing the second signs
everyone out. `nymbal dev` loads `.env`; in production the environment comes from your host.

## Checking it

```sh
npx nymbal config:validate
npx nymbal doctor
```

`config:validate` checks the file against the schema. `doctor` checks the whole project without changing anything:
the config, the installed packages, the command store and its migrations, and each slot's health. `--json` prints the
same as one document.
