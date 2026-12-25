import { z } from 'zod'
import { isCountryCode, US_STATES, type Slot } from '@nymbalhq/types'
import { BUILT_IN, PROVIDER_NAME, slotFolder } from './adapter-names.js'
import {
  COMMAND_STORES,
  REMOVED_INFRASTRUCTURE_KEYS,
  type InfrastructureSlot,
} from './known-infrastructure.js'
import { type CommerceSlot } from './known-providers.js'
import {
  clientIpHeaderProblem,
  trustedProxyMessage,
  trustedProxyProblem,
} from './trusted-proxies.js'

const rateLimitRuleSchema = z.object({
  requests: z.number().int().positive(),
  window: z.string().regex(/^\d+(ms|s|m|h)$/, 'window must look like "60s", "5m", "1h"'),
  action: z.enum(['block', 'challenge', 'throttle']),
  /** Counts only the requests to the path that carry this header, such as `x-nymbal-order-email`. */
  header: z.string().min(1).optional(),
})

const rateLimitPathPattern = /^\/[\w\-/*:]*$/

/** The schema's JWT secret when none is configured: fine for development, refused in production. */
export const DEFAULT_JWT_SECRET = 'dev-secret-please-override-me-1234567890'

/** A country a table row or the ship-from address names: one an address can carry, so a row cannot silently miss. */
const countrySchema = z.string().superRefine((code, ctx) => {
  if (isCountryCode(code)) return
  ctx.addIssue({
    code: z.ZodIssueCode.custom,
    message:
      code === 'UK'
        ? 'country is an ISO 3166-1 two-letter code; use "GB" for the United Kingdom'
        : `country is an ISO 3166-1 two-letter code in upper case, such as "GB"; '${code}' is not one`,
  })
})

/** An address the store ships from; `region` may be empty, for countries without one. */
const shipFromSchema = z.object({
  firstName: z.string().min(1),
  lastName: z.string().min(1),
  company: z.string().optional(),
  addressLine1: z.string().min(1),
  addressLine2: z.string().optional(),
  city: z.string().min(1),
  region: z.string(),
  postalCode: z.string().min(1),
  country: countrySchema,
  phone: z.string().optional(),
})

/** Whether Intl.DateTimeFormat, which formats dates in the store's zone, knows the zone. */
function isTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: zone })
    return true
  } catch (error) {
    if (error instanceof RangeError) return false
    throw error
  }
}

export const storeSchema = z.object({
  name: z.string().min(1),
  currency: z.string().length(3),
  locale: z.string().min(2),
  timezone: z
    .string()
    .refine(isTimeZone, 'store.timezone must be an IANA time zone such as Europe/London'),
  /** The storefront's public URL, which the order email links from; with none, the email has no link. */
  url: z
    .string()
    .url()
    .transform((url) => url.replace(/\/+$/, ''))
    .optional(),
  /** Where parcels are sent from, for shipping rates and tax. */
  shipFrom: shipFromSchema.optional(),
  /** Prices hold their tax: tax is extracted from them, not added on top. */
  pricesIncludeTax: z.boolean().default(false),
})

const quotedList = (values: readonly string[]): string => values.map((v) => `'${v}'`).join(', ')

/** A slot's value must be one the slot lists; an unknown one is named with the list. */
function infrastructureValue<const V extends readonly [string, ...string[]]>(
  slot: InfrastructureSlot,
  values: V,
) {
  return z.enum(values, {
    error: (issue) =>
      issue.code === 'invalid_value'
        ? `unknown ${slot} '${String(issue.input)}'; the ${slot} values are ${quotedList(values)}`
        : undefined,
  })
}

/**
 * npm's rules for a new package name: lower case and URL-safe, optionally `@scope/`, never starting with `.` or `_`.
 * The 214-character limit is checked beside it.
 */
const NPM_PACKAGE_NAME = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/

const packageNameSchema = z
  .string()
  .max(214, 'an npm package name is at most 214 characters')
  .regex(NPM_PACKAGE_NAME, 'must be an npm package name, such as `@acme/nymbal-search`')

/** A provider name, refused with the value and the pattern when it is not one: it becomes part of a package name. */
function providerNameSchema(where: string) {
  return z.string().superRefine((value, ctx) => {
    if (!PROVIDER_NAME.test(value)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `${where} '${value}' is not a provider name: a provider matches ${PROVIDER_NAME.source}`,
      })
    }
  })
}

/** How a slot's choice reads in a message: `payments.provider 'stripe'`, `infrastructure.media 's3'`. */
function choiceOf(slot: Slot, provider: string): string {
  if (slot === 'security') return `security.adapter '${provider}'`
  if (slot === 'documentStore' || slot === 'eventBus' || slot === 'media') {
    return `infrastructure.${slot} '${provider}'`
  }
  return `${slot}.provider '${provider}'`
}

/** `package` names a third party's adapter, which a built-in provider never is. */
function packageBesideBuiltIn(
  slot: Slot,
  block: { provider: string; package?: string | undefined },
  ctx: z.RefinementCtx,
): void {
  if (block.package === undefined || !BUILT_IN[slot].includes(block.provider)) return
  ctx.addIssue({
    code: z.ZodIssueCode.custom,
    path: ['package'],
    message: `${choiceOf(slot, block.provider)} is built in, so it takes no package: delete package, or give the third-party adapter's own provider name beside it`,
  })
}

/** `custom` is the adapter passed to `createApp`, which only a commerce slot takes. */
function customOutsideCommerce(slot: Slot, provider: string, ctx: z.RefinementCtx): void {
  if (provider !== 'custom') return
  ctx.addIssue({
    code: z.ZodIssueCode.custom,
    path: [slot === 'security' ? 'adapter' : 'provider'],
    message: `${choiceOf(slot, provider)}: only a commerce slot takes an adapter passed to createApp; name a third-party adapter with package: { provider: 'acme', package: '@acme/nymbal-${slotFolder(slot)}' }`,
  })
}

type BlockSlot = 'documentStore' | 'eventBus' | 'media'

/**
 * The providers whose connection the kernel builds itself, and what configures each: their block takes no `config`.
 * Any other provider gets the block's `config` as its adapter's `ctx.config`.
 */
const KERNEL_CONFIGURED: Readonly<Record<BlockSlot, Readonly<Record<string, string>>>> = {
  documentStore: {
    'in-memory': 'it is built in and takes none',
    redis: 'infrastructure.redis configures it',
    'postgres-jsonb': "it uses the command store's Postgres connection (DATABASE_URL)",
  },
  eventBus: {
    'in-process': 'it is built in and takes none',
    'redis-streams': 'infrastructure.redis configures it',
  },
  media: {
    'local-fs': 'it is built in and takes none',
    s3: 'infrastructure.s3 configures it',
  },
}

/** An infrastructure slot's block, `{ provider, package?, config? }`; a string is refused, saying how to write it. */
function infrastructureBlock(slot: BlockSlot) {
  return z
    .object(
      {
        provider: providerNameSchema(`infrastructure.${slot}`),
        /** The npm package the adapter comes from, in place of `@nymbalhq/<slot>-<provider>`. */
        package: packageNameSchema.optional(),
        /** The adapter's `ctx.config`, for a provider whose connection the kernel does not build. */
        config: z.record(z.string(), z.unknown()).optional(),
      },
      {
        error: (issue) =>
          issue.code === 'invalid_type' && typeof issue.input === 'string'
            ? `infrastructure.${slot} takes a block: write { provider: '${issue.input}' }`
            : undefined,
      },
    )
    .superRefine((block, ctx) => {
      customOutsideCommerce(slot, block.provider, ctx)
      packageBesideBuiltIn(slot, block, ctx)
      const configuredBy = Object.hasOwn(KERNEL_CONFIGURED[slot], block.provider)
        ? KERNEL_CONFIGURED[slot][block.provider]
        : undefined
      if (block.config !== undefined && configuredBy !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['config'],
          message: `infrastructure.${slot} '${block.provider}' takes no config: ${configuredBy}`,
        })
      }
    })
}

const INFRASTRUCTURE_KEYS = ['commandStore', 'documentStore', 'eventBus', 'media', 'redis', 's3']

function unrecognizedInfrastructureKeys(keys: string[]): string {
  return keys
    .map((key) =>
      (REMOVED_INFRASTRUCTURE_KEYS as readonly string[]).includes(key)
        ? `infrastructure.${key} was removed: it drives nothing, so delete it from the config`
        : `unknown infrastructure key '${key}'; the infrastructure keys are ${quotedList(INFRASTRUCTURE_KEYS)}`,
    )
    .join('; ')
}

/** The shared Redis connection of the `redis` document store and the `redis-streams` bus. */
export const redisSchema = z
  .object({
    /** Defaults to `REDIS_URL`. */
    url: z.string().min(1).optional(),
    /** Namespaces every key and stream; defaults to `NYMBAL_REDIS_PREFIX`, then `'nymbal'`. */
    prefix: z.string().min(1).optional(),
    /** How long a publish waits for the groups it delivers to (default 15 000). */
    ackTimeoutMs: z.number().int().positive().optional(),
    /** How long an entry may stay pending on a consumer before a live one takes it over (default 5 000). */
    claimIdleMs: z.number().int().positive().optional(),
    /** The approximate length each stream is trimmed to (default 10 000). */
    streamMaxLen: z.number().int().positive().optional(),
  })
  .strict()

const S3_KEYS = ['bucket', 'region', 'endpoint', 'prefix', 'publicUrl', 'forcePathStyle']

/**
 * The bucket `media: { provider: 's3' }` stores in. Each field falls back to the environment in the platform;
 * credentials are never config keys: the AWS SDK's default chain provides them.
 */
export const s3Schema = z
  .object(
    {
      /** Defaults to `S3_BUCKET`; one of the two is required. */
      bucket: z.string().min(1).optional(),
      /** Defaults to `AWS_REGION`, then `'us-east-1'`. */
      region: z.string().min(1).optional(),
      /** An S3-compatible API (MinIO, R2); defaults to `S3_ENDPOINT`, then AWS. */
      endpoint: z.string().min(1).optional(),
      /** Where every object key starts; defaults to `NYMBAL_S3_PREFIX`, then none. */
      prefix: z.string().optional(),
      /** Where the bucket's objects are served from (a CDN); defaults to `S3_PUBLIC_URL`, then the bucket's own URL. */
      publicUrl: z.string().min(1).optional(),
      /** Path-style requests; true by default when an endpoint is set. */
      forcePathStyle: z.boolean().optional(),
    },
    {
      error: (issue) =>
        issue.code === 'unrecognized_keys'
          ? `unknown infrastructure.s3 key${issue.keys.length > 1 ? 's' : ''} ${quotedList(issue.keys)}; the s3 keys are ${quotedList(S3_KEYS)}, and credentials come from the AWS SDK (AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, a profile or a role), never the config`
          : undefined,
    },
  )
  .strict()

export const infrastructureSchema = z
  .object(
    {
      commandStore: infrastructureValue('commandStore', COMMAND_STORES),
      documentStore: infrastructureBlock('documentStore'),
      eventBus: infrastructureBlock('eventBus'),
      media: infrastructureBlock('media').default({ provider: 'local-fs' }),
      redis: redisSchema.optional(),
      s3: s3Schema.optional(),
    },
    {
      error: (issue) =>
        issue.code === 'unrecognized_keys' ? unrecognizedInfrastructureKeys(issue.keys) : undefined,
    },
  )
  .strict()
  .superRefine((infra, ctx) => {
    if (infra.documentStore.provider === 'postgres-jsonb' && infra.commandStore !== 'postgres') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['documentStore'],
        message: `documentStore 'postgres-jsonb' shares the command store's Postgres connection, so it needs commandStore 'postgres' (not '${infra.commandStore}')`,
      })
    }
    if (
      infra.eventBus.provider === 'redis-streams' &&
      infra.documentStore.provider === 'in-memory'
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['eventBus'],
        message: `eventBus 'redis-streams' needs a shared documentStore ('redis' or 'postgres-jsonb'), not 'in-memory': a named group hands each event to one instance, so a per-process read model would miss the rest`,
      })
    }
    if (infra.s3 !== undefined && infra.media.provider !== 's3') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['s3'],
        message: `infrastructure.s3 configures media 's3', but media is '${infra.media.provider}': set media to 's3' or delete the s3 block`,
      })
    }
  })

/** Where a `cloudflare` store's rules go: required when `security.adapter` is `cloudflare`, read with `env()`. */
const cloudflareSchema = z.object({
  zoneId: z.string().optional(),
  apiToken: z.string().optional(),
  /** The Cloudflare v4 API; the adapter defaults it to https://api.cloudflare.com/client/v4. */
  apiBase: z.string().url().optional(),
})

const customRuleSchema = z.object({
  name: z.string().min(1),
  expression: z.string().min(1),
  action: z.enum(['block', 'managed_challenge', 'js_challenge', 'log']),
})

/** An RFC 9110 field name. */
const HEADER_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
/** Headers HTTP, the API or a CDN already gives a meaning, which a CDN would overwrite or the API would misread. */
const OWNED_HEADERS = [
  'host',
  'cookie',
  'authorization',
  'content-length',
  'content-type',
  'transfer-encoding',
  'connection',
  'forwarded',
  'x-nymbal-shopper',
  'x-correlation-id',
  'x-real-ip',
]

const DURATION_UNIT_MS = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const
const DURATION = /^(\d+)(ms|s|m|h|d)$/

/** A duration such as `15m` in ms, or undefined when it is not one. */
export function durationMs(text: string): number | undefined {
  const match = DURATION.exec(text)
  if (match === null) return undefined
  return Number(match[1]) * DURATION_UNIT_MS[match[2] as keyof typeof DURATION_UNIT_MS]
}

/**
 * An access token outlives a sign-out and a changed password until it expires, so it is bounded; a refresh token that
 * died first would end every session at each access token's expiry.
 */
const ACCESS_TTL_MIN_MS = 60_000
const ACCESS_TTL_MAX_MS = 3_600_000

const LEGACY_UNTIL = 'security.auth.legacy.until'
/** Imported password hashes are weaker than the store's own, so one setting keeps them honoured for a year at most. */
const LEGACY_UNTIL_MAX_DAYS = 366

/** A `YYYY-MM-DD` that names a real day, as ms at 00:00 UTC; undefined for anything else. */
function calendarDateMs(text: string): number | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return undefined
  const at = Date.parse(`${text}T00:00:00.000Z`)
  return !Number.isNaN(at) && new Date(at).toISOString().startsWith(text) ? at : undefined
}

const LEGACY_REMOTE_URL = 'security.auth.legacy.remote.url'
const LEGACY_REMOTE_TIMEOUT = 'security.auth.legacy.remote.timeoutMs'
const LEGACY_REMOTE_TIMEOUT_MESSAGE = `${LEGACY_REMOTE_TIMEOUT} must be a whole number of milliseconds from 500 to 10000`

/**
 * The old platform's endpoint a sign-in asks about an address with no password here. HTTPS only, and never with
 * credentials in the URL, where an error or a log line printing it would carry them: the shared secret is
 * NYMBAL_LEGACY_AUTH_SECRET. No message echoes the URL.
 */
const legacyRemoteSchema = z.object({
  url: z
    .string({ error: `${LEGACY_REMOTE_URL} must be an https:// URL` })
    .superRefine((url, ctx) => {
      const parsed = URL.canParse(url) ? new URL(url) : null
      const problem =
        parsed === null
          ? 'must be an https:// URL'
          : parsed.protocol !== 'https:'
            ? 'must use https://'
            : parsed.username !== '' || parsed.password !== ''
              ? 'must not hold a user name or password; the old platform is sent NYMBAL_LEGACY_AUTH_SECRET as a bearer'
              : null
      if (problem !== null)
        ctx.addIssue({ code: 'custom', message: `${LEGACY_REMOTE_URL} ${problem}` })
    }),
  timeoutMs: z
    .number({ error: LEGACY_REMOTE_TIMEOUT_MESSAGE })
    .int(LEGACY_REMOTE_TIMEOUT_MESSAGE)
    .min(500, LEGACY_REMOTE_TIMEOUT_MESSAGE)
    .max(10_000, LEGACY_REMOTE_TIMEOUT_MESSAGE)
    .default(5000),
})

/**
 * When imported WordPress password hashes stop being honoured, the costliest bcrypt among them the store accepts, and
 * the old platform asked until then about a shopper with no password here.
 */
const legacyPasswordsSchema = z.object({
  until: z
    .string({ error: `${LEGACY_UNTIL} must be a date written YYYY-MM-DD` })
    .superRefine((until, ctx) => {
      const at = calendarDateMs(until)
      if (at === undefined) {
        ctx.addIssue({
          code: 'custom',
          message: `${LEGACY_UNTIL} must be a calendar date written YYYY-MM-DD; it is "${until}"`,
        })
        return
      }
      const now = new Date()
      const bound = Date.UTC(
        now.getUTCFullYear(),
        now.getUTCMonth(),
        now.getUTCDate() + LEGACY_UNTIL_MAX_DAYS,
      )
      if (at > bound) {
        ctx.addIssue({
          code: 'custom',
          message: `${LEGACY_UNTIL} must be at most ${LEGACY_UNTIL_MAX_DAYS} days from today; it is ${until}`,
        })
      }
    }),
  maxCost: z
    .union([z.literal(10), z.literal(11), z.literal(12)], {
      error: 'security.auth.legacy.maxCost must be 10, 11 or 12',
    })
    .default(10),
  remote: legacyRemoteSchema.optional(),
})

const originLockHeaderSchema = z.string().superRefine((header, ctx) => {
  const lower = header.toLowerCase()
  const problem = !HEADER_TOKEN.test(header)
    ? 'is not an HTTP header name'
    : OWNED_HEADERS.includes(lower) || lower.startsWith('x-forwarded-') || lower.startsWith('cf-')
      ? 'is a header HTTP, a CDN or the API already uses; choose your own, such as X-Nymbal-Origin'
      : null
  if (problem !== null) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `security.originLock.header '${header}' ${problem}`,
    })
  }
})

const securityFields = z.object({
  /** `middleware` is the kernel's own; any other resolves as a commerce provider does, `security-<adapter>`. */
  adapter: providerNameSchema('security.adapter'),
  /** The npm package the adapter comes from, in place of `@nymbalhq/security-<adapter>`. */
  package: packageNameSchema.optional(),
  /** A third-party adapter's `ctx.config`; `cloudflare` reads `security.cloudflare`, and `middleware` takes none. */
  config: z.record(z.string(), z.unknown()).optional(),
  rateLimit: z
    .record(
      z.string().regex(rateLimitPathPattern, {
        message: 'rate limit keys must start with "/" and use only letters, numbers, -, _, /, *, :',
      }),
      rateLimitRuleSchema,
      // Zod 4 reports a bad key as "Invalid key in record" and nests the key schema's message; surface that message.
      { error: (issue) => (issue.code === 'invalid_key' ? issue.issues[0]?.message : undefined) },
    )
    .default({}),
  botProtection: z
    .object({
      mode: z.enum(['off', 'managed', 'strict']).default('off'),
      allowList: z.array(z.string()).default([]),
    })
    .default({ mode: 'off', allowList: [] }),
  headers: z
    .object({
      hsts: z.boolean().default(true),
      contentSecurityPolicy: z
        .union([z.enum(['strict', 'relaxed', 'off']), z.string()])
        .default('strict'),
      referrerPolicy: z.string().default('strict-origin-when-cross-origin'),
      xFrameOptions: z.enum(['deny', 'sameorigin']).default('deny'),
    })
    .prefault({}),
  csrf: z.boolean().default(true),
  /** The header a CDN proves a request crossed it in; `NYMBAL_ORIGIN_SECRET` holds the value and turns the lock on. */
  originLock: z.object({ header: originLockHeaderSchema.default('X-Nymbal-Origin') }).prefault({}),
  auth: z
    .object({
      jwtSecret: z.string().min(16).default(DEFAULT_JWT_SECRET),
      accessTtl: z
        .string()
        .regex(/^\d+(ms|s|m|h|d)$/, 'TTL must look like "15m"')
        .default('15m'),
      refreshTtl: z
        .string()
        .regex(/^\d+(ms|s|m|h|d)$/, 'TTL must look like "7d"')
        .default('7d'),
      /**
       * Whether a sign-up must follow a mailed link before it signs in. Absent: `required` exactly when the email
       * adapter delivers (anything but `native`), else `off`.
       */
      verification: z.enum(['required', 'off']).optional(),
      legacy: legacyPasswordsSchema.optional(),
    })
    .superRefine((auth, ctx) => {
      const access = durationMs(auth.accessTtl)
      const refresh = durationMs(auth.refreshTtl)
      if (access === undefined || refresh === undefined) return
      if (access < ACCESS_TTL_MIN_MS || access > ACCESS_TTL_MAX_MS) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['accessTtl'],
          message: `security.auth.accessTtl must be between 1m and 1h; it is ${auth.accessTtl}`,
        })
      }
      if (refresh <= access) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['refreshTtl'],
          message: `security.auth.refreshTtl must be longer than the access token's ${auth.accessTtl}; it is ${auth.refreshTtl}`,
        })
      }
    })
    .prefault({}),
  cloudflare: cloudflareSchema.optional(),
  geo: z
    .object({
      block: z
        .array(z.string().regex(/^[A-Z]{2}$/, 'geo.block codes are ISO 3166 alpha-2, like "RU"'))
        .default([]),
    })
    .default({ block: [] }),
  customRules: z.array(customRuleSchema).default([]),
  managedRulesets: z.array(z.enum(['cloudflare', 'owasp'])).default([]),
})

export const securitySchema = securityFields.superRefine((security, ctx) => {
  customOutsideCommerce('security', security.adapter, ctx)
  packageBesideBuiltIn('security', { provider: security.adapter, package: security.package }, ctx)
  if (
    security.config !== undefined &&
    (security.adapter === 'middleware' || security.adapter === 'cloudflare')
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['config'],
      message: `security.config is a third-party adapter's config; security.adapter '${security.adapter}' ${security.adapter === 'cloudflare' ? 'reads security.cloudflare' : 'takes none'}`,
    })
  }
  if (security.adapter === 'cloudflare') {
    for (const field of ['zoneId', 'apiToken'] as const) {
      if (!security.cloudflare?.[field]) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['cloudflare', field],
          message: `security.adapter 'cloudflare' needs security.cloudflare.${field}`,
        })
      }
    }
  }
  const seen = new Set<string>()
  security.customRules.forEach((rule, i) => {
    if (seen.has(rule.name)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['customRules', i, 'name'],
        message: `customRules has two rules named '${rule.name}'; names must be unique`,
      })
    }
    seen.add(rule.name)
  })
})

/** A commerce slot's block: any provider name, the npm package it comes from, and the adapter's config. */
function adapterBlock(slot: CommerceSlot) {
  return z
    .object({
      provider: providerNameSchema(`${slot}.provider`),
      config: z.record(z.string(), z.unknown()).optional(),
      /**
       * The npm package the adapter comes from, in place of `@nymbalhq/<slot>-<provider>`. On a `custom` slot it is for
       * tooling (`nymbal test:contracts`): the kernel takes the adapter passed to `createApp` and imports nothing.
       */
      package: packageNameSchema.optional(),
    })
    .superRefine((block, ctx) => packageBesideBuiltIn(slot, block, ctx))
}

/** The promotions slot's block: every other slot's fields, and what a cart with no code does when the engine is down. */
function promotionsBlock() {
  return z
    .object({
      provider: providerNameSchema('promotions.provider'),
      config: z.record(z.string(), z.unknown()).optional(),
      package: packageNameSchema.optional(),
      onUnavailable: z.enum(['proceed', 'refuse']).default('proceed'),
    })
    .superRefine((block, ctx) => packageBesideBuiltIn('promotions', block, ctx))
}

/**
 * The notifications slot's block: every other slot's fields, and the addresses told through the store's email slot.
 * An address is checked here, at load, so a typo is refused rather than never mailed.
 */
function notificationsBlock() {
  return z
    .object({
      provider: providerNameSchema('notifications.provider'),
      config: z.record(z.string(), z.unknown()).optional(),
      package: packageNameSchema.optional(),
      email: z.array(z.string()).default([]),
    })
    .superRefine((block, ctx) => {
      packageBesideBuiltIn('notifications', block, ctx)
      block.email.forEach((address, i) => {
        if (z.email().safeParse(address).success) return
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['email', i],
          message: `commerce.notifications.email[${i}] is not an email address: '${address}'`,
        })
      })
    })
}

/** A percent from 0 to 100 written with at most four decimals, so it is a whole number of parts per million. */
const taxPercentSchema = z
  .number()
  .min(0)
  .max(100)
  .refine(
    (percent) => Math.abs(percent * 10_000 - Math.round(percent * 10_000)) < 1e-6,
    'a tax percent has at most four decimals, such as 8.875',
  )

/** A jurisdiction the store collects tax in: a country, or one of its regions (a US state by its postal code). */
const taxRateSchema = z
  .object({
    country: countrySchema,
    region: z.string().min(1).optional(),
    percent: taxPercentSchema,
    /** The rate for a tax code in this jurisdiction, over `percent`. */
    codes: z.record(z.string(), taxPercentSchema).optional(),
    /** Delivery is taxed at `percent` unless this is false; `codes` do not reach it. */
    taxShipping: z.boolean().default(true),
  })
  .superRefine((row, ctx) => {
    if (row.country === 'US' && row.region !== undefined && !Object.hasOwn(US_STATES, row.region)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['region'],
        message: `a US region is a state's two-letter code or DC, such as "CA"; '${row.region}' is not one`,
      })
    }
  })

/** The tax slot's block: every other slot's fields, the native rate table, and what checkout does when the engine is down. */
function taxBlock() {
  return z
    .object({
      provider: providerNameSchema('tax.provider'),
      config: z.record(z.string(), z.unknown()).optional(),
      package: packageNameSchema.optional(),
      onUnavailable: z.enum(['refuse', 'native']).default('refuse'),
      rates: z.array(taxRateSchema).default([]),
    })
    .superRefine((block, ctx) => {
      packageBesideBuiltIn('tax', block, ctx)
      const seen = new Set<string>()
      block.rates.forEach((row, i) => {
        const key = `${row.country}/${row.region?.trim().toUpperCase() ?? ''}`
        if (seen.has(key)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['rates', i],
            message: `two rows for ${row.region === undefined ? row.country : `${row.country} ${row.region}`}; a jurisdiction has one row`,
          })
        }
        seen.add(key)
      })
      if (block.onUnavailable === 'native' && block.rates.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['rates'],
          message: "onUnavailable 'native' falls back to the rate table, which is empty",
        })
      }
    })
}

/** A flat delivery option, priced in `store.currency`'s minor units. */
const shippingRateSchema = z.object({
  id: z
    .string()
    .regex(
      /^[a-z0-9_-]{1,64}$/,
      'a shipping option id is 1 to 64 of a-z, 0-9, _ and -, such as "express"',
    ),
  name: z.string().min(1).max(64),
  /** Absent: every country no other row names. */
  countries: z.array(countrySchema).min(1).optional(),
  amountMinor: z.number().int().nonnegative(),
  /** Free when the goods, after their discount, come to at least this. */
  freeOverMinor: z.number().int().positive().optional(),
  estimatedDays: z.number().int().nonnegative().optional(),
})

/** The shipping slot's block: every other slot's fields and the native rate table the checkout prices from. */
function shippingBlock() {
  return z
    .object({
      provider: providerNameSchema('shipping.provider'),
      config: z.record(z.string(), z.unknown()).optional(),
      package: packageNameSchema.optional(),
      rates: z.array(shippingRateSchema).default([]),
      /** What prices checkout's shipping: the rate table (none: one free option), or the adapter's carrier rates. */
      pricing: z.enum(['table', 'carrier']).default('table'),
      /** The weight of one unit whose variant has none, for a carrier's parcel. */
      defaultWeightGrams: z
        .number()
        .refine(
          (grams) => Number.isInteger(grams) && grams > 0,
          'defaultWeightGrams is a whole number of grams above 0',
        )
        .optional(),
    })
    .superRefine((block, ctx) => {
      packageBesideBuiltIn('shipping', block, ctx)
      if (block.pricing === 'carrier' && block.rates.length > 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['rates'],
          message:
            "pricing is 'carrier' and rates has rows: the table and the carrier both price checkout; choose one",
        })
      }
      if (block.pricing === 'carrier' && block.defaultWeightGrams === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['defaultWeightGrams'],
          message:
            "pricing 'carrier' needs defaultWeightGrams: the weight of one unit whose variant has none",
        })
      }
      const seen = new Set<string>()
      block.rates.forEach((row, i) => {
        if (seen.has(row.id)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['rates', i, 'id'],
            message: `two shipping options with the id '${row.id}'; a caller chooses an option by its id`,
          })
        }
        seen.add(row.id)
      })
    })
}

export const commerceSchema = z.object({
  payments: adapterBlock('payments'),
  email: adapterBlock('email'),
  reviews: adapterBlock('reviews'),
  search: adapterBlock('search'),
  analytics: adapterBlock('analytics'),
  shipping: shippingBlock(),
  tax: taxBlock(),
  // Absent is the kernel's own engine, so a config written before the slot existed keeps working.
  promotions: promotionsBlock().default({ provider: 'native', onUnavailable: 'proceed' }),
  notifications: notificationsBlock().default({ provider: 'native', email: [] }),
  ai: adapterBlock('ai'),
  orders: z
    .object({
      numberPrefix: z.string().min(1).default('NYM'),
      numberStart: z.number().int().nonnegative().default(1000),
      /** How long an order key opens the order on its own: the checkout's, and the order email's. */
      keyLifetime: z
        .object({
          checkout: z
            .string()
            .regex(/^\d+(ms|s|m|h|d)$/, 'TTL must look like "48h"')
            .default('48h'),
          email: z
            .string()
            .regex(/^\d+(ms|s|m|h|d)$/, 'TTL must look like "30d"')
            .default('30d'),
        })
        .prefault({}),
    })
    .prefault({}),
})

export const httpSchema = z.object({
  adapter: z.enum(['fastify', 'hono']).default('fastify'),
  port: z.number().int().positive().default(3001),
  host: z.string().default('0.0.0.0'),
  /**
   * The proxies in front whose `X-Forwarded-For` sets the client address the rate limiter keys on: `loopback`,
   * `linklocal`, `uniquelocal`, an IP address or a CIDR. Unset, `loopback`; NYMBAL_TRUSTED_PROXIES replaces it.
   */
  trustedProxies: z
    .array(
      z.string().superRefine((entry, ctx) => {
        const problem = trustedProxyProblem(entry)
        if (problem !== null) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: trustedProxyMessage(entry, 'http.trustedProxies', problem),
          })
        }
      }),
    )
    .optional(),
  /**
   * One header a listed proxy sets to the client's address (`True-Client-IP`, `CF-Connecting-IP`), read in place of
   * `X-Forwarded-For` and only from a listed proxy. NYMBAL_CLIENT_IP_HEADER replaces it.
   */
  clientIpHeader: z
    .string()
    .superRefine((name, ctx) => {
      const problem = clientIpHeaderProblem(name)
      if (problem !== null)
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `'${name}' ${problem}` })
    })
    .optional(),
  trustProxy: z
    .never({
      error:
        "http.trustProxy was removed: list the proxies in front in http.trustedProxies (or NYMBAL_TRUSTED_PROXIES), such as ['loopback'] or ['uniquelocal']",
    })
    .optional(),
  cors: z
    .object({
      allowedOrigins: z
        .array(z.string())
        .default(['http://localhost:3000', 'http://localhost:4321']),
      // Sites running the cart kit: credentialed CORS on the cart's routes alone, so their scripts never reach a token.
      kitOrigins: z.array(z.string()).default([]),
      credentials: z.boolean().default(true),
    })
    .prefault({}),
})

export const deploymentSchema = z.object({
  strategy: z.enum(['standard', 'blue-green']).default('standard'),
})

export const featuresSchema = z.object({
  staging: z.boolean().default(false),
  heartbeat: z.boolean().default(false),
})

/**
 * What `nymbal heartbeat` checks, once `features.heartbeat` is on. The store check checks out with `store.email`, which
 * the store places and cancels at once; the card check charges and refunds the saved card when both ids are set.
 */
export const heartbeatSchema = z.object({
  /** Default `http://127.0.0.1:<http.port>`. */
  apiUrl: z.string().url().optional(),
  /** Default `store.url`; with neither, the storefront pages are not checked. */
  storefrontUrl: z.string().url().optional(),
  store: z
    .object({
      email: z.string().min(1).optional(),
      address: shipFromSchema.optional(),
      /** The variant taken; absent, the first product whose first variant has stock. */
      sku: z.string().min(1).optional(),
    })
    .prefault({}),
  card: z
    .object({
      /** The provider's customer id (Stripe `cus_…`). */
      customer: z.string().min(1).optional(),
      /** The provider's payment method id (Stripe `pm_…`), saved to that customer. */
      paymentMethod: z.string().min(1).optional(),
      /** In `store.currency`: no one constant clears every currency's minimum charge. */
      amountMinor: z.number().int().positive().default(100),
    })
    .prefault({}),
  /**
   * Asks the payments provider about the store's pending orders and fails when one is paid there: its webhook never
   * arrived or was not applied. Runs only where the provider delivers webhooks.
   */
  webhooks: z.boolean().default(true),
})

/**
 * The bucket delivered events past retention are archived to before they are deleted. Its objects hold customer
 * data, so it must be private: never the media bucket, which serves its objects publicly. Credentials come from the
 * AWS SDK's default chain, as `infrastructure.s3`'s do.
 */
export const eventArchiveSchema = z
  .object({
    adapter: z.literal('s3'),
    bucket: z.string().min(1),
    /** Where every archive key starts; none when not given. */
    prefix: z.string().optional(),
    /** `'us-east-1'` when not given. */
    region: z.string().min(1).optional(),
    /** An S3-compatible API (MinIO, R2). */
    endpoint: z.string().min(1).optional(),
    /** Path-style requests; true by default when an endpoint is set. */
    forcePathStyle: z.boolean().optional(),
  })
  .strict()

export const eventsSchema = z
  .object({
    /** Days a delivered event stays in the log. */
    retentionDays: z.number().int().min(1).default(30),
    archive: eventArchiveSchema.optional(),
  })
  .strict()

/**
 * The nightly look at the store's own figures. `at` is the store time (`store.timezone`) from which the night is due,
 * as two-digit hours and minutes. The night is due from `at` until midnight, so the latest is 22:59: a later one leaves
 * the scheduler's tick too few minutes of the day to land in.
 */
export const nightShiftSchema = z
  .object({
    enabled: z.boolean().default(true),
    at: z
      .string()
      .regex(
        /^([01]\d|2[0-2]):[0-5]\d$/,
        'at must be a store time from "00:00" to "22:59", so the night has an hour to run',
      )
      .default('03:00'),
    /** Guidance per insight from `commerce.ai`: how many of a night's insights are sent to the model; 0 sends none. */
    ai: z
      .object({ maxInsightsPerNight: z.number().int().min(0).max(20).default(5) })
      .strict()
      .default({ maxInsightsPerNight: 5 }),
  })
  .strict()

const MCP_WRITES = ['proposal', 'apply'] as const

/**
 * The AI crawlers `robots.txt` names and allows by default, each as its vendor documents it:
 * - GPTBot, OAI-SearchBot, ChatGPT-User: https://platform.openai.com/docs/bots
 * - ClaudeBot, Claude-User, Claude-SearchBot:
 *   https://support.claude.com/en/articles/8896518-does-anthropic-crawl-data-from-the-web-and-how-can-site-owners-block-the-crawler
 * - PerplexityBot, Perplexity-User: https://docs.perplexity.ai/guides/bots
 * - Google-Extended: https://developers.google.com/search/docs/crawling-indexing/google-common-crawlers
 * - Applebot-Extended: https://support.apple.com/en-us/119829
 */
export const DEFAULT_AGENT_CRAWLERS: readonly string[] = Object.freeze([
  'GPTBot',
  'OAI-SearchBot',
  'ChatGPT-User',
  'ClaudeBot',
  'Claude-User',
  'Claude-SearchBot',
  'PerplexityBot',
  'Perplexity-User',
  'Google-Extended',
  'Applebot-Extended',
])

const CRAWL_OTHERS = ['allow', 'disallow'] as const

/** The customer fields the store's AI surfaces name: what MCP withholds and what the assistant masks. */
export const CUSTOMER_FIELDS = ['email', 'phone', 'address', 'postcode', 'name'] as const
export type CustomerField = (typeof CUSTOMER_FIELDS)[number]
/** The fields both surfaces keep from an AI by default: names are sent. */
export const DEFAULT_CUSTOMER_FIELDS = ['email', 'phone', 'address', 'postcode'] as const

/** The customer fields the admin's assistant can send to its AI provider as placeholders (`[email-1]`). */
export const ASSISTANT_MASK_FIELDS = CUSTOMER_FIELDS
export type AssistantMaskField = CustomerField
export const DEFAULT_ASSISTANT_MASK = DEFAULT_CUSTOMER_FIELDS

/** The link types the Agentic Commerce Protocol (2026-04-17) names for a session's `links`. */
export const ACP_LINK_TYPES = [
  'terms_of_use',
  'privacy_policy',
  'return_policy',
  'shipping_policy',
  'contact_us',
  'about_us',
  'faq',
  'support',
] as const

/** The shortest key `agents.acp.keys` takes. */
export const ACP_KEY_MIN_LENGTH = 32

/** What an ACP key's name may be: it becomes the order source `agent:<name>`. */
export const ACP_KEY_NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/

/**
 * One assistant's ACP key. A refusal never echoes what was typed: a key pasted into the wrong field would reach a
 * terminal or a CI log.
 */
const acpKeyEntry = z
  .object({
    name: z.string().regex(ACP_KEY_NAME, {
      error: `must match ${ACP_KEY_NAME.source}: a lower-case letter or digit, then up to 39 of a-z, 0-9, '.', '_' or '-'`,
    }),
    key: z
      .string()
      .min(ACP_KEY_MIN_LENGTH, { error: `must be at least ${ACP_KEY_MIN_LENGTH} characters` }),
  })
  .strict()

/** Each name labels one key and each key has one name, so revoking one assistant never revokes another. */
const acpKeys = z.array(acpKeyEntry).superRefine((entries, ctx) => {
  entries.forEach((entry, j) => {
    const sameName = entries.findIndex((other) => other.name === entry.name)
    if (sameName < j) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [j, 'name'],
        message: `is already the name of agents.acp.keys.${sameName}`,
      })
    }
    const sameKey = entries.findIndex((other) => other.key === entry.key)
    if (sameKey < j) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [j, 'key'],
        message: `is already the key of agents.acp.keys.${sameKey} (${entries[sameKey]!.name}): give each assistant its own`,
      })
    }
  })
})

/** The product fields the content role may propose. */
export const CONTENT_ROLE_FIELDS = ['seoTitle', 'seoDescription'] as const

/** The category fields the content role may propose. */
export const CATEGORY_ROLE_FIELDS = ['seoTitle', 'seoDescription', 'guide'] as const

/**
 * The content role: a weekly (or daily) night-shift review that asks the store's model for SEO copy on products whose
 * declared `fields` are missing or break the copy rules, and leaves each answer as a pending proposal. It writes
 * nothing itself. `prompt` is the merchant's voice, added to the role's instructions; `maxProducts` bounds the
 * requests of one run and `maxTokensPerRun` the tokens it may spend. After the products it reviews up to
 * `maxCategories` categories for their `categoryFields`; `[]` turns the category review off.
 */
const contentRoleSchema = z
  .object({
    enabled: z.boolean().default(false),
    schedule: z.enum(['weekly', 'daily']).default('weekly'),
    fields: z
      .array(z.enum(CONTENT_ROLE_FIELDS))
      .min(1)
      .transform((fields) => [...new Set(fields)])
      .default(() => [...CONTENT_ROLE_FIELDS]),
    prompt: z.string().min(1).max(2000).optional(),
    maxProducts: z.number().int().min(1).max(50).default(20),
    maxTokensPerRun: z.number().int().min(1000).default(100_000),
    categoryFields: z
      .array(z.enum(CATEGORY_ROLE_FIELDS))
      .transform((fields) => [...new Set(fields)])
      .default(() => [...CATEGORY_ROLE_FIELDS]),
    maxCategories: z.number().int().min(1).max(20).default(5),
  })
  .strict()

/**
 * How agents reach the store. Under `mcp.writes: 'proposal'` an admin command tool's call is kept as a proposal an
 * admin approves or rejects, unless `autoApprove` lists its command; `'apply'` approves every command at the call.
 * Either way the proposal is recorded. A command that moves money cannot be listed in `autoApprove`. `ucp` is the
 * Universal Commerce Protocol profile and its MCP endpoint; `links` are the legal pages a UCP checkout names. `acp`
 * is the Agentic Commerce Protocol's checkout (beta, off unless enabled), held by the bearer keys in `keys`, one per
 * assistant by name, each at least 32 characters. `crawl` is what `robots.txt`, `llms.txt` and the product feed serve.
 * `assistant` is what the admin's assistant may send its AI provider.
 */
export const agentsSchema = z
  .object({
    mcp: z
      .object({
        enabled: z.boolean().default(true),
        writes: z
          .enum(MCP_WRITES, {
            error: (issue) =>
              issue.code === 'invalid_value'
                ? `must be 'proposal' or 'apply', not ${JSON.stringify(issue.input)}`
                : undefined,
          })
          .default('proposal'),
        /** The customer fields no admin tool result sends an MCP client; [] sends them. */
        withhold: z
          .array(z.enum(CUSTOMER_FIELDS))
          .transform((fields) => [...new Set(fields)])
          .default(() => [...DEFAULT_CUSTOMER_FIELDS]),
      })
      .strict()
      .prefault({}),
    autoApprove: z.array(z.string().min(1)).default([]),
    ucp: z
      .object({
        enabled: z.boolean().default(true),
        links: z
          .array(
            z
              .object({
                type: z.string().min(1),
                url: z.string().url(),
                title: z.string().optional(),
              })
              .strict(),
          )
          .default([]),
      })
      .strict()
      .prefault({}),
    acp: z
      .object({
        enabled: z.boolean().default(false),
        keys: acpKeys.optional(),
        apiKey: z
          .never({
            error:
              "agents.acp.apiKey was removed: name each key in agents.acp.keys, such as [{ name: 'muse', key: env('NYMBAL_ACP_API_KEY_MUSE') }]",
          })
          .optional(),
        links: z
          .array(
            z
              .object({
                type: z.enum(ACP_LINK_TYPES),
                url: z.string().url(),
                title: z.string().optional(),
              })
              .strict(),
          )
          .default([]),
        merchantId: z.string().min(1).optional(),
      })
      .strict()
      .prefault({}),
    crawl: z
      .object({
        robots: z.boolean().default(true),
        llms: z.boolean().default(true),
        feed: z.boolean().default(true),
        allow: z.array(z.string().min(1)).default(() => [...DEFAULT_AGENT_CRAWLERS]),
        others: z
          .enum(CRAWL_OTHERS, {
            error: (issue) =>
              issue.code === 'invalid_value'
                ? `must be 'allow' or 'disallow', not ${JSON.stringify(issue.input)}`
                : undefined,
          })
          .default('allow'),
      })
      .strict()
      .prefault({}),
    assistant: z
      .object({
        /** false keeps every tool that answers a customer's email, phone or address off the admin's assistant. */
        customerData: z.boolean().default(true),
        /** The fields sent as placeholders; [] sends them as they are. */
        mask: z
          .array(z.enum(CUSTOMER_FIELDS))
          .transform((fields) => [...new Set(fields)])
          .default(() => [...DEFAULT_CUSTOMER_FIELDS]),
      })
      .strict()
      .prefault({}),
    roles: z
      .object({ content: contentRoleSchema.prefault({}) })
      .strict()
      .prefault({}),
  })
  .strict()

export const nymbalConfigSchema = z
  .object({
    store: storeSchema,
    template: z.enum(['astro', 'nextjs']),
    infrastructure: infrastructureSchema,
    security: securitySchema,
    commerce: commerceSchema,
    http: httpSchema,
    deployment: deploymentSchema,
    features: featuresSchema.default({
      staging: false,
      heartbeat: false,
    }),
    events: eventsSchema.prefault({}),
    agents: agentsSchema.prefault({}),
    heartbeat: heartbeatSchema.prefault({}),
    nightShift: nightShiftSchema.prefault({}),
  })
  .superRefine((cfg, ctx) => {
    if (cfg.features.heartbeat) {
      const { store, card } = cfg.heartbeat
      for (const field of ['email', 'address'] as const) {
        if (store[field] === undefined) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['heartbeat', 'store', field],
            message: `heartbeat.store.${field} is required while features.heartbeat is on`,
          })
        }
      }
      if ((card.customer === undefined) !== (card.paymentMethod === undefined)) {
        const missing = card.customer === undefined ? 'customer' : 'paymentMethod'
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['heartbeat', 'card', missing],
          message: `heartbeat.card.${missing} is missing: set both card ids for the card check, or neither`,
        })
      }
    }
    const archiveBucket = cfg.events.archive?.bucket
    if (
      archiveBucket !== undefined &&
      cfg.infrastructure.media.provider === 's3' &&
      archiveBucket === cfg.infrastructure.s3?.bucket
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['events', 'archive', 'bucket'],
        message: `events.archive.bucket is infrastructure.s3.bucket ('${archiveBucket}'), the media bucket, which serves its objects publicly; archive events to a private bucket of their own`,
      })
    }
    if (cfg.agents.roles.content.enabled) {
      const problem =
        cfg.commerce.ai.provider === 'none'
          ? 'the content role needs commerce.ai: set an AI provider, or leave the role off'
          : !cfg.nightShift.enabled
            ? 'the content role runs in the night shift: turn nightShift.enabled on, or leave the role off'
            : null
      if (problem !== null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['agents', 'roles', 'content', 'enabled'],
          message: problem,
        })
      }
    }
    // SMTP left the kernel for @nymbalhq/email-smtp; a native block still asking for it would print to the console.
    const email = cfg.commerce.email
    if (email.provider === 'native' && email.config?.['transport'] === 'smtp') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['commerce', 'email', 'config', 'transport'],
        message: `the native email provider only prints to the console; for SMTP mail set email.provider to 'smtp' (@nymbalhq/email-smtp)`,
      })
    }
    if (cfg.commerce.shipping.pricing === 'carrier' && cfg.store.shipFrom === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['store', 'shipFrom'],
        message: `commerce.shipping.pricing is 'carrier', which rates every parcel from store.shipFrom; set the address the store ships from`,
      })
    }
  })

export type NymbalConfigInput = z.input<typeof nymbalConfigSchema>
export type NymbalConfig = z.output<typeof nymbalConfigSchema>
