import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { storefrontUp } from './throwaway.js'

// The storefront's wait, against real sockets: a server of the test's own holds a port on one loopback address, or
// nothing does and the child `start` spawns serves it. What the wait may never do is take another process's answer
// for the storefront's.

const children: ChildProcess[] = []
const servers: Server[] = []
const scratch = mkdtempSync(join(tmpdir(), 'nymbal-throwaway-'))

afterEach(async () => {
  for (const child of children.splice(0)) child.kill('SIGKILL')
  await Promise.all(
    servers.splice(0).map((s) => new Promise<void>((done) => s.close(() => done()))),
  )
})

afterAll(() => rmSync(scratch, { recursive: true, force: true }))

/** A port nothing listens on just now. */
function openPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address()
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0
      s.close(() => resolve(port))
    })
  })
}

/** Another process's server on `host`, answering every request 200; its port. */
function holdOn(host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer((_req, res) => res.end('someone else'))
    servers.push(s)
    s.once('error', reject)
    s.listen(0, host, () => {
      const addr = s.address()
      resolve(typeof addr === 'object' && addr !== null ? addr.port : 0)
    })
  })
}

/**
 * A `start` that spawns a storefront on `port` (listening a moment after it starts, as a real one does), counting its
 * calls. The child writes its pid to `marker` when it serves its first request, before it answers.
 */
function starter(port: number, marker: string) {
  const calls: ChildProcess[] = []
  const script = `
    const { createServer } = require('node:http')
    const { existsSync, writeFileSync } = require('node:fs')
    setTimeout(() => {
      createServer((_req, res) => {
        if (!existsSync(process.env.MARKER)) writeFileSync(process.env.MARKER, String(process.pid))
        res.end(String(process.pid))
      }).listen(Number(process.env.PORT), '127.0.0.1')
    }, 200)
  `
  const start = () => {
    const child = spawn(process.execPath, ['-e', script], {
      env: { ...process.env, PORT: String(port), MARKER: marker },
      stdio: 'ignore',
    })
    children.push(child)
    calls.push(child)
    return child
  }
  return { start, calls }
}

const outcome = (p: Promise<unknown>) =>
  p.then(
    () => 'resolved',
    (e: unknown) => (e instanceof Error ? e.message : String(e)),
  )

describe('storefrontUp refuses a port another process holds', () => {
  for (const host of ['127.0.0.1', '::1']) {
    it(`AC-1: a port another server holds on ${host} rejects naming the port, and start is never called`, async () => {
      const port = await holdOn(host)
      const { start, calls } = starter(port, join(scratch, `never-${port}`))

      const result = await outcome(storefrontUp(`http://127.0.0.1:${port}`, start))

      expect(result).toBe(
        `Port ${port} was taken by another process before the storefront started: run the command again`,
      )
      expect(calls.length).toBe(0)
    })
  }

  it('AC-1: on a free port start is called once and the wait resolves only once that child has answered', async () => {
    const port = await openPort()
    const marker = join(scratch, `served-${port}`)
    const { start, calls } = starter(port, marker)

    const result = await outcome(storefrontUp(`http://127.0.0.1:${port}`, start))

    expect(result).toBe('resolved')
    expect(calls.length).toBe(1)
    // The marker is written before the child's first answer, so it exists when the wait saw that answer.
    expect(readFileSync(marker, 'utf8')).toBe(String(calls[0]!.pid))
  }, 30_000)
})
