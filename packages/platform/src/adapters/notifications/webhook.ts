import { createHmac, timingSafeEqual } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import {
  ConfigError,
  type Logger,
  type NotificationDelivery,
  type NotificationsAdapter,
  type NotifyResult,
} from '@nymbalhq/types'
import { okHealth } from '../base.js'
import { addSecret } from '../../settings/secret-set.js'

/** Where the webhook provider reads its signing secret when the config gives none. */
export const NOTIFICATIONS_SECRET_ENV = 'NYMBAL_NOTIFICATIONS_SECRET'

const TIMEOUT_MAX_MS = 10_000
const AT = 'commerce.notifications.config'

interface Target {
  url: URL
  secret: string
  timeoutMs: number
}

function targetOf(config: unknown, env: NodeJS.ProcessEnv): Target {
  const block = (config ?? {}) as Record<string, unknown>
  const raw = block['url']
  let url: URL | undefined
  try {
    url = typeof raw === 'string' ? new URL(raw) : undefined
  } catch {
    url = undefined
  }
  if (url === undefined || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
    throw new ConfigError(`${AT}.url must be the http or https URL notifications are posted to`, {
      code: 'config.notifications_url',
      context: { slot: 'notifications', field: 'url' },
    })
  }
  const given = block['secret']
  const secret =
    typeof given === 'string' && given !== '' ? given : env[NOTIFICATIONS_SECRET_ENV] || undefined
  if (secret === undefined) {
    throw new ConfigError(
      `${AT}.secret is not set, nor is ${NOTIFICATIONS_SECRET_ENV}: notifications are signed with it`,
      { code: 'config.notifications_secret', context: { slot: 'notifications', field: 'secret' } },
    )
  }
  const timeoutMs = block['timeoutMs'] ?? TIMEOUT_MAX_MS
  if (
    typeof timeoutMs !== 'number' ||
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > TIMEOUT_MAX_MS
  ) {
    throw new ConfigError(`${AT}.timeoutMs must be a whole number of ms from 1 to 10000`, {
      code: 'config.notifications_timeout',
      context: { slot: 'notifications', field: 'timeoutMs' },
    })
  }
  return { url, secret, timeoutMs }
}

/** A 2xx was taken; a timeout, 408, 429 and 5xx are worth another try; any other answer is a refusal. */
function answered(status: number): NotifyResult {
  if (status >= 200 && status < 300) return { delivered: true, retryable: false }
  const retryable = status === 408 || status === 429 || status >= 500
  return { delivered: false, retryable, detail: String(status) }
}

/** HMAC-SHA256 of `<t>.<raw body>` under the secret, in hex: the `v1` of `x-nymbal-signature`. */
function signature(secret: string, t: number, rawBody: string): string {
  return createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex')
}

/**
 * What a receiver checks of a push: `header` (`x-nymbal-signature`) signs the raw body under `secret`, and its time is
 * within `toleranceSeconds` (five minutes) of now. Constant time, so a forged signature learns nothing.
 */
export function verifyNotificationSignature(
  secret: string,
  header: string,
  rawBody: string,
  options: { nowSeconds?: number; toleranceSeconds?: number } = {},
): boolean {
  const match = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header)
  if (match === null) return false
  const t = Number(match[1])
  const now = options.nowSeconds ?? Date.now() / 1000
  if (Math.abs(now - t) > (options.toleranceSeconds ?? 300)) return false
  return timingSafeEqual(
    Buffer.from(match[2]!, 'hex'),
    Buffer.from(signature(secret, t, rawBody), 'hex'),
  )
}

/**
 * One signed POST, redirects not followed. node:http, not fetch: fetch answers some statuses (407, 421) by failing or
 * by sending again. The detail is a status or an error code, never the URL, whose path may hold a token.
 */
function post(target: Target, body: string, id: string): Promise<NotifyResult> {
  const t = Math.floor(Date.now() / 1000)
  const v1 = signature(target.secret, t, body)
  const send = target.url.protocol === 'https:' ? httpsRequest : httpRequest
  return new Promise((resolve) => {
    let done = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (result: NotifyResult) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(result)
    }
    const req = send(target.url, {
      method: 'POST',
      agent: false,
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
        'x-nymbal-delivery': id,
        'x-nymbal-event': 'notification.raised',
        'x-nymbal-signature': `t=${t},v1=${v1}`,
      },
    })
    timer = setTimeout(() => {
      finish({ delivered: false, retryable: true, detail: 'timeout' })
      req.destroy()
    }, target.timeoutMs)
    // The status is the answer: the body is not read, so a receiver that streams one for ever holds no socket.
    req.on('response', (res) => {
      finish(answered(res.statusCode ?? 0))
      res.destroy()
    })
    req.on('error', (err: NodeJS.ErrnoException) => {
      finish({ delivered: false, retryable: true, detail: err.code ?? 'network' })
    })
    req.end(body)
  })
}

/** The kernel's webhook provider: a JSON POST the receiver verifies by its HMAC-SHA256 signature. */
export function createWebhookNotificationsAdapter(deps: {
  logger: Logger
  env?: NodeJS.ProcessEnv
}): NotificationsAdapter {
  let target: Target | undefined
  return {
    kind: 'notifications',
    providerName: 'webhook',
    capabilities: () => ['push'],
    producesEvents: [],
    consumesEvents: [],
    async initialize(config) {
      target = targetOf(config, deps.env ?? process.env)
      addSecret(target.secret)
    },
    // Asked often and by anyone: a request to the receiver would page the merchant.
    healthCheck: () => okHealth(),
    async notify(delivery: NotificationDelivery) {
      if (target === undefined) {
        return { delivered: false, retryable: true, detail: 'not initialized' }
      }
      const body = JSON.stringify({ notification: delivery.notification, store: delivery.store })
      return post(target, body, delivery.notification.id)
    },
  }
}
