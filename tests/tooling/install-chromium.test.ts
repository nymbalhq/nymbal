// Reads: scripts/install-chromium.sh
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

// CI's browser install on a runner whose first apt mirror crawls: a bounded try, then one without that mirror. The
// commands it runs are stand-ins on PATH that log their arguments; `pnpm` answers with the exit codes given, in turn.

const SCRIPT = fileURLToPath(new URL('../../scripts/install-chromium.sh', import.meta.url))
const created: string[] = []
afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function install(what: string[], codes: number[]): { status: number | null; calls: string[] } {
  const dir = mkdtempSync(join(tmpdir(), 'nymbal-install-chromium-'))
  created.push(dir)
  const log = join(dir, 'log')
  const bin = (name: string, body: string): void => {
    writeFileSync(join(dir, name), `#!/usr/bin/env bash\necho "${name} $*" >> "${log}"\n${body}\n`)
    chmodSync(join(dir, name), 0o755)
  }
  writeFileSync(log, '')
  codes.forEach((code, i) => writeFileSync(join(dir, `code-${i + 1}`), String(code)))
  bin('pnpm', `exit "$(cat "${dir}/code-$(grep -c '^pnpm ' "${log}")")"`)
  bin('sudo', '')
  bin('pgrep', 'exit 1')
  // GNU timeout, which macOS lacks: drops its options and its bound, and runs the command.
  bin('timeout', 'while [[ "$1" == -* ]]; do shift; done; shift; exec "$@"')
  const run = spawnSync('bash', [SCRIPT, ...what], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${dir}:${process.env['PATH']}` },
  })
  return { status: run.status, calls: readFileSync(log, 'utf8').split('\n').filter(Boolean) }
}

const playwright = (args: string): string =>
  `pnpm --filter @nymbalhq/e2e exec playwright ${args} chromium`
const ofKind = (calls: string[], name: string): string[] =>
  calls.filter((call) => call.startsWith(`${name} `))

describe('install-chromium.sh', () => {
  it.each([
    { what: 'browser', args: 'install --with-deps' },
    { what: 'libraries', args: 'install-deps' },
  ])('$what: one bounded try when it works, and the mirrors left alone', ({ what, args }) => {
    const { status, calls } = install([what], [0])
    expect(status).toBe(0)
    expect(ofKind(calls, 'pnpm')).toEqual([playwright(args)])
    expect(ofKind(calls, 'timeout')).toHaveLength(1)
    expect(ofKind(calls, 'sudo')).toEqual([])
  })

  it('a try cut off at its bound is followed by one without the Azure mirror, once what is left of apt has stopped', () => {
    const { status, calls } = install(['libraries'], [124, 0])
    expect(status).toBe(0)
    const at = (start: string): number => calls.findIndex((call) => call.startsWith(start))
    const order = [
      at('pnpm '),
      at('sudo pkill -x apt-get'),
      at('sudo dpkg --configure -a'),
      at('sudo sed -i /azure'),
      calls.findLastIndex((call) => call.startsWith('pnpm ')),
    ]
    expect(order).toEqual([...new Set(order)].filter((i) => i >= 0).sort((a, b) => a - b))
    expect(ofKind(calls, 'pnpm')).toEqual(Array(2).fill(playwright('install-deps')))
  })

  it('fails when the second try fails too, and refuses anything but browser or libraries', () => {
    expect(install(['libraries'], [124, 1]).status).toBe(1)
    const refused = [install([], [0]), install(['firefox'], [0])]
    expect(refused).toEqual(refused.map(() => ({ status: 2, calls: [] })))
  })
})
