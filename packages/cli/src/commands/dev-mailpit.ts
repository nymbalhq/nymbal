import { spawn, spawnSync } from 'node:child_process'
import { conventionPackage, type NymbalConfig } from '@nymbalhq/config'
import { installLine } from '@nymbalhq/platform'
import { isInstalled } from '../recipes/holders.js'

const CONTAINER = 'nymbal-dev-mailpit'
const IMAGE = 'axllent/mailpit:v1.22.0'
const HOST = '127.0.0.1'
const DEFAULT_FROM = 'Nymbal Dev <dev@nymbal.local>'
const POLL_MS = 200
const PROBE_TIMEOUT_MS = 2000
const STOP_TIMEOUT_MS = 10_000

export interface MailpitPorts {
  smtp: number
  ui: number
}

/** Why `--mailpit` cannot run; the message is the one line `dev` prints. */
export class MailpitError extends Error {}

function portFrom(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const text = env[name]?.trim() ?? ''
  if (text === '') return fallback
  const port = Number(text)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new MailpitError(`${name} must be an integer from 1 to 65535, got "${text}"`)
  }
  return port
}

/** Mailpit's own default ports, unless `NYMBAL_MAILPIT_SMTP_PORT` and `NYMBAL_MAILPIT_UI_PORT` move them. */
export function mailpitPorts(env: NodeJS.ProcessEnv): MailpitPorts {
  return {
    smtp: portFrom(env, 'NYMBAL_MAILPIT_SMTP_PORT', 1025),
    ui: portFrom(env, 'NYMBAL_MAILPIT_UI_PORT', 8025),
  }
}

/** Where the developer reads the mail. */
export function mailpitUrl(ports: MailpitPorts): string {
  return `http://localhost:${ports.ui}`
}

/** `config` with its mail sent to Mailpit: a new object, so what the project's file says is kept as it was. */
export function withMailpit(config: NymbalConfig, ports: MailpitPorts): NymbalConfig {
  const from = config.commerce.email.config?.['from']
  return {
    ...config,
    commerce: {
      ...config.commerce,
      email: {
        provider: 'smtp',
        config: {
          from: typeof from === 'string' && from !== '' ? from : DEFAULT_FROM,
          smtp: { host: HOST, port: ports.smtp, secure: false },
        },
      },
    },
  }
}

export interface MailpitDeps {
  /** Does a Mailpit answer at `url`? */
  probe(url: string): Promise<boolean>
  /** Rejects when the command cannot be started. */
  run(command: string, args: string[]): Promise<{ code: number; stderr: string }>
  waitMs?: number
}

/** Docker's reason: its `docker:` line, which follows the progress of an image download, else its first line. */
function dockerReason(stderr: string): string {
  const lines = stderr.split('\n').filter((line) => line.trim() !== '')
  return (lines.find((line) => line.startsWith('docker: ')) ?? lines[0] ?? '').trim()
}

/**
 * A Mailpit on `ports`: the one already answering there, else a container started with Docker. `started` is true only
 * for the container, which the caller stops.
 */
export async function ensureMailpit(
  ports: MailpitPorts,
  deps: MailpitDeps,
): Promise<{ started: boolean }> {
  // Not /api/v1/info: it looks up Mailpit's latest release first, which takes seconds offline.
  const url = `http://${HOST}:${ports.ui}/api/v1/webui`
  if (await deps.probe(url)) return { started: false }

  const refuse = (reason: string) =>
    new MailpitError(
      `--mailpit needs Docker, or a Mailpit already running at ${mailpitUrl(ports)} (SMTP on port ${ports.smtp}): ${reason}`,
    )
  const publish = (host: number, container: number) => ['-p', `${HOST}:${host}:${container}`]
  const result = await deps
    .run('docker', [
      ...['run', '-d', '--rm', '--name', CONTAINER],
      ...publish(ports.smtp, 1025),
      ...publish(ports.ui, 8025),
      IMAGE,
    ])
    .catch((error: unknown) => {
      const missing = (error as { code?: unknown } | null)?.code === 'ENOENT'
      throw refuse(missing ? 'the docker command was not found' : String(error))
    })
  if (result.code !== 0) {
    throw refuse(dockerReason(result.stderr) || `docker run exited with code ${result.code}`)
  }

  const waitMs = deps.waitMs ?? 30_000
  const deadline = Date.now() + waitMs
  while (!(await deps.probe(url))) {
    if (Date.now() >= deadline) {
      await deps.run('docker', ['stop', CONTAINER]).catch(() => undefined)
      throw refuse(`the container started but did not answer within ${waitMs / 1000} s`)
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS))
  }
  return { started: true }
}

async function probe(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) })
    // Another server on the port may answer any path with a page of its own.
    return res.ok && Object.hasOwn((await res.json()) as object, 'MessageRelay')
  } catch {
    return false
  }
}

function run(command: string, args: string[]): Promise<{ code: number; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()))
    child.once('error', reject)
    child.once('close', (code) => resolve({ code: code ?? 1, stderr }))
  })
}

/**
 * What `dev --mailpit` does before it opens anything: refuses a project whose mail could not be sent or whose links
 * would go nowhere, makes sure a Mailpit is up, and returns the run's config and the address to read the mail at. A
 * container it started is stopped when the process exits. A kill, or Ctrl-C before the shutdown handlers are set,
 * leaves it running.
 */
export async function useMailpit(
  config: NymbalConfig,
  projectRoot: string,
  env: NodeJS.ProcessEnv,
  log: (line: string) => void,
): Promise<{ config: NymbalConfig; url: string }> {
  const ports = mailpitPorts(env)
  const pkg = conventionPackage('email', 'smtp')
  if (!isInstalled(pkg, projectRoot)) {
    throw new MailpitError(`--mailpit needs ${pkg}: ${installLine([pkg], env, projectRoot)}`)
  }
  if (config.store.url === undefined) {
    throw new MailpitError(
      '--mailpit needs store.url in nymbal.config.ts: the links in the mail are built from it',
    )
  }

  const { started } = await ensureMailpit(ports, {
    probe,
    run: (command, args) => {
      if (args[0] === 'run')
        log('Starting Mailpit with Docker (the first run downloads its image).')
      return run(command, args)
    },
  })
  if (started) {
    process.once('exit', () => {
      spawnSync('docker', ['stop', CONTAINER], { stdio: 'ignore', timeout: STOP_TIMEOUT_MS })
    })
  }

  const { provider } = config.commerce.email
  if (provider !== 'native') {
    log(`--mailpit: this run sends its mail to Mailpit, not through email.provider '${provider}'.`)
  }
  return { config: withMailpit(config, ports), url: mailpitUrl(ports) }
}

/** The line that says mailed links miss the storefront, when it runs on another port than `store.url`'s; else null. */
export function mailLinkNote(storeUrl: string, storefrontPort: number): string | null {
  const { port, protocol } = new URL(storeUrl)
  const linked = port === '' ? (protocol === 'https:' ? 443 : 80) : Number(port)
  if (linked === storefrontPort) return null
  return `Links in the mail point at store.url (${storeUrl}), but the storefront is at http://localhost:${storefrontPort}.`
}
