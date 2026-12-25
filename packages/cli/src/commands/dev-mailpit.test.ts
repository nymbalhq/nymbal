import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { nymbalConfigSchema, type NymbalConfig } from '@nymbalhq/config'
import { resolveVerification } from '@nymbalhq/platform'
import { storeConfig } from '../../../../tests/support/start.js'
import {
  ensureMailpit,
  mailLinkNote,
  mailpitPorts,
  withMailpit,
  type MailpitDeps,
} from './dev-mailpit.js'

const portArb = fc.integer({ min: 1, max: 65535 })
const portsArb = fc.record({ smtp: portArb, ui: portArb })
const PORTS = { smtp: 1025, ui: 8025 }

function configWith(email: Record<string, unknown>, auth: Record<string, unknown> = {}) {
  const base = storeConfig()
  return nymbalConfigSchema.parse({
    ...base,
    security: { ...(base['security'] as object), auth },
    commerce: { ...(base['commerce'] as object), email },
  })
}

const fromArb = fc.option(fc.emailAddress(), { nil: undefined })
const emailArb = fc
  .record({
    provider: fc.constantFrom('native', 'smtp', 'mailgun', 'custom'),
    from: fromArb,
    config: fc.boolean(),
    package: fc.boolean(),
  })
  .map((g) => ({
    from: g.config ? g.from : undefined,
    block: {
      provider: g.provider,
      ...(g.config && {
        config: { ...(g.from !== undefined && { from: g.from }), apiKey: 'live-key' },
      }),
      ...(g.package && g.provider !== 'native' && { package: '@shop/mail' }),
    },
  }))

const withoutEmail = (config: NymbalConfig) => ({
  ...config,
  commerce: { ...config.commerce, email: null },
})

describe('AC-1: withMailpit', () => {
  it('AC-1: property: whatever the email block, mail goes over smtp to 127.0.0.1 at the SMTP port from the store’s own address when it has one, every other key is kept, and the input is unchanged', () => {
    fc.assert(
      fc.property(emailArb, portsArb, ({ block, from }, ports) => {
        const config = configWith(block)
        const before = structuredClone(config)
        const { email } = withMailpit(config, ports).commerce

        expect(email).toEqual({
          provider: 'smtp',
          config: {
            from: from ?? 'Nymbal Dev <dev@nymbal.local>',
            smtp: { host: '127.0.0.1', port: ports.smtp, secure: false },
          },
        })
        expect(withoutEmail(withMailpit(config, ports))).toEqual(withoutEmail(before))
        expect(config).toEqual(before)
      }),
    )
  })
})

describe('AC-2: sign-up confirmation under withMailpit', () => {
  it.each([
    [undefined, 'required'],
    ['required', 'required'],
    ['off', 'off'],
  ] as const)('AC-2: security.auth.verification %s resolves %s', (configured, resolved) => {
    const auth = configured === undefined ? {} : { verification: configured }
    const config = withMailpit(configWith({ provider: 'native' }, auth), PORTS)
    const delivers = config.commerce.email.provider !== 'native'

    expect(resolveVerification(config.security.auth.verification, delivers)).toBe(resolved)
  })
})

/** Docker and Mailpit as `ensureMailpit` sees them: `answersAfter` probes fail once the container runs. */
function machine(opts: { running?: boolean; answersAfter?: number; run?: MailpitDeps['run'] }) {
  const commands: string[][] = []
  const probed: string[] = []
  let up = opts.running ?? false
  let left = opts.answersAfter ?? 0
  const deps: MailpitDeps = {
    probe: async (url) => {
      probed.push(url)
      if (!up) return false
      return left-- <= 0
    },
    run: async (command, args) => {
      commands.push([command, ...args])
      if (opts.run !== undefined) return opts.run(command, args)
      if (args[0] === 'run') up = true
      return { code: 0, stderr: '' }
    },
  }
  return { deps, commands, probed }
}

/** The host side of each `-p` a docker command publishes, by container port. */
function published(command: string[]): Record<string, string> {
  const maps = command.filter((_, i) => command[i - 1] === '-p')
  return Object.fromEntries(
    maps.map((m) => [m.slice(m.lastIndexOf(':') + 1), m.slice(0, m.lastIndexOf(':'))]),
  )
}

describe('AC-3: ensureMailpit', () => {
  it('AC-3: a Mailpit that already answers is used as it is: no command runs', async () => {
    const { deps, commands, probed } = machine({ running: true })

    expect(await ensureMailpit({ smtp: 2525, ui: 9025 }, deps)).toEqual({ started: false })
    expect(commands).toEqual([])
    expect(probed.map((url) => new URL(url).host)).toEqual(['127.0.0.1:9025'])
  })

  it('AC-3: with none answering, one container of the pinned image is started, published on 127.0.0.1 only, and it resolves once that answers', async () => {
    const { deps, commands, probed } = machine({ answersAfter: 1 })

    expect(await ensureMailpit({ smtp: 2525, ui: 9025 }, deps)).toEqual({ started: true })
    expect(commands).toHaveLength(1)
    const [command] = commands
    expect(command!.slice(0, 2)).toEqual(['docker', 'run'])
    expect(command!.at(-1)).toBe('axllent/mailpit:v1.22.0')
    expect(command![command!.indexOf('--name') + 1]).toBe('nymbal-dev-mailpit')
    expect(published(command!)).toEqual({ '1025': '127.0.0.1:2525', '8025': '127.0.0.1:9025' })
    // Asked before the container, then until it answered.
    expect(probed).toHaveLength(3)
  })
})

async function refusalOf(deps: MailpitDeps): Promise<string> {
  try {
    await ensureMailpit(PORTS, deps)
  } catch (error) {
    return (error as Error).message
  }
  throw new Error('ensureMailpit resolved')
}

describe('AC-4: ensureMailpit says why there is no Mailpit', () => {
  const needs = /needs Docker, or a Mailpit already running at http:\/\/localhost:8025 .*: /

  it('AC-4: docker is not installed', async () => {
    const { deps } = machine({
      run: () => Promise.reject(Object.assign(new Error('spawn docker'), { code: 'ENOENT' })),
    })
    const message = await refusalOf(deps)

    expect(message).toMatch(needs)
    expect(message).toMatch(/: the docker command was not found$/)
  })

  it.each([
    [
      'its first line',
      'failed to connect to the docker API\nmore\n',
      'failed to connect to the docker API',
    ],
    [
      'the error after a download’s progress',
      "Unable to find image 'axllent/mailpit:v1.22.0' locally\ndocker: Error response from daemon: no such host\n\nRun 'docker run --help' for more information\n",
      'docker: Error response from daemon: no such host',
    ],
    ['the exit code when it said nothing', '', 'docker run exited with code 125'],
  ])('AC-4: docker run fails: the one-line message carries %s', async (_, stderr, reason) => {
    const { deps } = machine({ run: async () => ({ code: 125, stderr }) })
    const message = await refusalOf(deps)

    expect(message).toMatch(needs)
    expect(message.endsWith(`: ${reason}`), message).toBe(true)
    expect(message.split('\n')).toHaveLength(1)
  })

  it('AC-4: a container that never answers is stopped, and the wait ends at waitMs', async () => {
    const { deps, commands } = machine({ answersAfter: Number.POSITIVE_INFINITY })
    const message = await refusalOf({ ...deps, waitMs: 50 })

    expect(message).toMatch(needs)
    expect(message).toMatch(/did not answer within 0.05 s$/)
    const name = commands[0]![commands[0]!.indexOf('--name') + 1]
    expect(commands.slice(1)).toEqual([['docker', 'stop', name]])
  })
})

function portsOrRefusal(env: NodeJS.ProcessEnv) {
  try {
    return mailpitPorts(env)
  } catch (error) {
    return (error as Error).message.split(',')[0]
  }
}

describe('mailpitPorts', () => {
  it('property: each variable moves its own port, blank or unset keeps 1025 and 8025, and a value that is no port is refused by name', () => {
    const textArb = fc.oneof(
      portArb.map(String),
      fc.constantFrom(undefined, '', ' '),
      fc.constantFrom('0', '65536', '80.5', 'mail', '-1'),
    )
    fc.assert(
      fc.property(textArb, textArb, (smtp, ui) => {
        const env = { NYMBAL_MAILPIT_SMTP_PORT: smtp, NYMBAL_MAILPIT_UI_PORT: ui }
        const want = (text: string | undefined, fallback: number) =>
          text === undefined || text.trim() === '' ? fallback : Number(text)
        const wanted = { smtp: want(smtp, 1025), ui: want(ui, 8025) }
        const valid = (n: number) => Number.isInteger(n) && n >= 1 && n <= 65535

        const refused = !valid(wanted.smtp)
          ? 'NYMBAL_MAILPIT_SMTP_PORT'
          : !valid(wanted.ui)
            ? 'NYMBAL_MAILPIT_UI_PORT'
            : null

        expect(portsOrRefusal(env)).toEqual(
          refused === null ? wanted : `${refused} must be an integer from 1 to 65535`,
        )
      }),
    )
  })
})

describe('AC-10: mailLinkNote', () => {
  it('AC-10: property: a storefront on store.url’s port needs no note; on any other, the note names both addresses', () => {
    fc.assert(
      fc.property(portArb, portArb, (linked, actual) => {
        const url = `http://localhost:${linked}`
        expect(mailLinkNote(url, linked)).toBeNull()
        if (linked === actual) return
        const note = mailLinkNote(url, actual)
        expect(note).toContain(`(${url})`)
        expect(note).toContain(`http://localhost:${actual}.`)
      }),
    )
  })

  it('AC-10: a store.url with no port is on its scheme’s own', () => {
    expect(mailLinkNote('http://localhost', 80)).toBeNull()
    expect(mailLinkNote('https://shop.example', 443)).toBeNull()
    expect(mailLinkNote('https://shop.example', 4321)).toContain('(https://shop.example)')
  })
})
