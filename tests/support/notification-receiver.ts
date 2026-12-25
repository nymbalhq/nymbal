import { createHmac } from 'node:crypto'
import { createServer as createHttpServer, type IncomingHttpHeaders } from 'node:http'
import { createServer as createTcpServer, type Socket } from 'node:net'

// What a merchant runs at the other end of `commerce.notifications`: an HTTP endpoint that keeps every request as it
// arrived (method, path, headers, raw bytes) and answers as the test says, a status or nothing at all. The signature
// is checked here from the raw bytes, as a receiver would, and never with the kernel's own code. Beside it, a port
// that accepts and never answers, for a provider or a database that hangs.

/** The environment variable the webhook provider reads its secret from when the config gives none. */
export const NOTIFICATIONS_SECRET_ENV = 'NYMBAL_NOTIFICATIONS_SECRET'

/** The body of a push, as a receiver reads it. */
export interface PushBody {
  notification: {
    id: string
    key: string
    state: string
    severity: string
    title: string
    summary: string
    source: string
    occurredAt: string
    data: Record<string, string | number | boolean>
  }
  store: { name: string; url?: string }
}

export interface ReceivedPush {
  method: string
  path: string
  headers: IncomingHttpHeaders
  rawBody: string
  /** Date.now() when the whole request had arrived. */
  at: number
}

/** A status, a status with headers (a redirect), or `silent`: the request is read and never answered. */
export type ReceiverAnswer = number | { status: number; headers: Record<string, string> } | 'silent'

export interface NotificationReceiver {
  port: number
  /** The URL to configure; its path holds `RECEIVER_TOKEN`, as a chat service's incoming webhook holds one. */
  url: string
  /** Every request, in arrival order. */
  requests: ReceivedPush[]
  /** How the next requests are answered (200 at first). */
  answer(next: ReceiverAnswer): void
  /** Stops listening and cuts open connections: the port then refuses. Idempotent. */
  close(): Promise<void>
}

/** A secret in the URL's path, which no error, log or line may show. */
export const RECEIVER_TOKEN = 'T0KENinTHEpath9f3a'

/** Starts a receiver on 127.0.0.1; `port` listens where an earlier one did, as a receiver that came back. */
export async function startNotificationReceiver(
  options: { port?: number; answer?: ReceiverAnswer } = {},
): Promise<NotificationReceiver> {
  const requests: ReceivedPush[] = []
  let answer: ReceiverAnswer = options.answer ?? 200
  const server = createHttpServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      requests.push({
        method: req.method ?? '',
        path: req.url ?? '',
        headers: req.headers,
        rawBody: Buffer.concat(chunks).toString('utf8'),
        at: Date.now(),
      })
      if (answer === 'silent') return
      const { status, headers } =
        typeof answer === 'number' ? { status: answer, headers: {} } : answer
      res.writeHead(status, headers).end()
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port ?? 0, '127.0.0.1', resolve)
  })
  const { port } = server.address() as { port: number }
  return {
    port,
    url: `http://127.0.0.1:${port}/hooks/${RECEIVER_TOKEN}`,
    requests,
    answer(next) {
      answer = next
    },
    async close() {
      if (!server.listening) return
      const closed = new Promise<void>((resolve) => server.close(() => resolve()))
      server.closeAllConnections()
      await closed
    },
  }
}

export const pushOf = (request: ReceivedPush): PushBody => JSON.parse(request.rawBody) as PushBody

/**
 * A push's signature header taken apart, and whether its `v1` is HMAC-SHA256 of `<t>.<raw body>` under `secret`. The
 * header is `t=<unix seconds>,v1=<hex>` and nothing else.
 */
export function signatureOf(
  request: Pick<ReceivedPush, 'headers' | 'rawBody'>,
  secret: string,
): { t: number; valid: boolean } {
  const header = String(request.headers['x-nymbal-signature'] ?? '')
  const match = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(header)
  if (match === null) return { t: Number.NaN, valid: false }
  const expected = createHmac('sha256', secret)
    .update(`${match[1]}.${request.rawBody}`)
    .digest('hex')
  return { t: Number(match[1]), valid: match[2] === expected }
}

export interface SilentPort {
  port: number
  /** Connections accepted so far. */
  accepted(): number
  close(): Promise<void>
}

/** A port on 127.0.0.1 that accepts every connection, reads what it is sent and never answers. */
export async function openSilentPort(): Promise<SilentPort> {
  const sockets = new Set<Socket>()
  let accepted = 0
  const server = createTcpServer((socket) => {
    accepted += 1
    sockets.add(socket)
    socket.on('error', () => socket.destroy()).on('close', () => sockets.delete(socket))
    socket.resume()
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const { port } = server.address() as { port: number }
  return {
    port,
    accepted: () => accepted,
    async close() {
      if (!server.listening) return
      const closed = new Promise<void>((resolve) => server.close(() => resolve()))
      for (const socket of sockets) socket.destroy()
      await closed
    },
  }
}
