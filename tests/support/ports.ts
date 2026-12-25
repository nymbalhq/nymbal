import { randomInt } from 'node:crypto'
import { createServer } from 'node:net'

/**
 * A port nothing holds now, for a server started later. It is drawn below the ranges Linux (32768 up) and macOS (49152
 * up) hand out to every `listen(0)` and outgoing connection, so the system gives it to nothing else meanwhile.
 */
export async function freePort(): Promise<number> {
  for (let tries = 0; tries < 50; tries += 1) {
    const port = randomInt(20_000, 32_000)
    if (await canListen(port)) return port
  }
  throw new Error('no free port found from 20000 to 31999')
}

/** Each address in turn: macOS lets one bind on every interface succeed beside a server on 127.0.0.1 or 0.0.0.0. */
async function canListen(port: number): Promise<boolean> {
  for (const host of ['127.0.0.1', '0.0.0.0', '::1', '::']) {
    const free = await new Promise<boolean>((resolve) => {
      const srv = createServer()
      // A machine without IPv6 has nothing on it to clash with.
      srv.once('error', (e: NodeJS.ErrnoException) => resolve(e.code !== 'EADDRINUSE'))
      srv.listen(port, host, () => srv.close(() => resolve(true)))
    })
    if (!free) return false
  }
  return true
}

/** A port nothing listens on: free a moment ago, and never bound by the test. */
export const closedPort = freePort
