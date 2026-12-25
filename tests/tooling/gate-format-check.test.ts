// Reads: scripts/gate.ts, scripts/sentinels.ts, scripts/stack.ts, scripts/test-census.ts
import { chmodSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { plan, run } from '../../scripts/gate'
import {
  childEnv,
  cleanupScratch,
  gateCli,
  git,
  REPO,
  type Scratch,
  scratchRepo,
  write,
} from './scratch-gate'

// The lint step also holds the files a change touches to Prettier, and only those: code nobody touched keeps its old
// shape until a change reaches it. The step is the real gate's, on a scratch repository where ESLint is a stand-in
// that passes, so only the formatting can make it red.

afterEach(cleanupScratch)

const UNFORMATTED = 'export const  a = {b:1}\n'
const FORMATTED = 'export const a = { b: 1 }\n'

const BASE_FILES = {
  'package.json': '{ "name": "format-scratch", "private": true }\n',
  '.prettierrc': '{ "semi": false }\n',
  '.prettierignore': 'generated\n',
  'src/untouched.ts': UNFORMATTED,
  'src/edited.ts': FORMATTED,
  'src/deleted.ts': UNFORMATTED,
  'src/before.ts': UNFORMATTED,
  'src/links/target.ts': FORMATTED,
}

type Lint = { status: string | undefined; output: string; named: string[]; fix: string | undefined }

/** The lint step CI runs (`--full --only lint`), or the plain gate's, against the scratch's first commit. */
async function lint(
  repo: Scratch,
  args = ['--full', '--only', 'lint'],
  env: Record<string, string> = {},
): Promise<Lint> {
  const base = git(repo.root, 'rev-list', '--max-parents=0', 'HEAD')
  const { steps, output } = await gateCli(repo, [...args, '--base', base, '--json'], env)
  return {
    status: steps.find((s) => s.name === 'lint')?.status,
    output,
    named: [...output.matchAll(/^not formatted: (.+)$/gm)].map((m) => m[1]!).sort(),
    fix: /^fix: (.+)$/m.exec(output)?.[1],
  }
}

/** A base commit and one empty commit on it, so the base is a commit a change can be judged against. */
function repoWithHead(): Scratch {
  const repo = scratchRepo(BASE_FILES)
  git(repo.root, 'commit', '-q', '--allow-empty', '-m', 'work')
  return repo
}

describe('the lint step checks the formatting of the files a change touches', () => {
  it('is red naming each unformatted file added, edited, renamed or untracked, and its fix command makes it green', async () => {
    const repo = repoWithHead()
    const written: Record<string, string> = {
      'app/[slug]/added page.ts': UNFORMATTED,
      'src/edited.ts': UNFORMATTED,
      'src/fine.ts': FORMATTED,
      'src/untracked.ts': UNFORMATTED,
    }
    for (const [path, text] of Object.entries(written)) write(repo.root, path, text)
    renameSync(join(repo.root, 'src/before.ts'), join(repo.root, 'src/after.ts'))
    git(repo.root, 'add', '-A', '--', '.', ':!src/untracked.ts')
    git(repo.root, 'commit', '-q', '-m', 'change')

    const red = await lint(repo)
    expect(red.status, red.output).toBe('red')
    const unformatted = Object.keys(written).filter((path) => written[path] === UNFORMATTED)
    expect(red.named, red.output).toEqual([...unformatted, 'src/after.ts'].sort())

    // The command as printed, through a shell, with the repository's own Prettier behind `pnpm exec`.
    writeFileSync(
      join(repo.bin, 'pnpm'),
      `#!/bin/sh\n[ "$1" = exec ] || exit 0\nshift 2\nexec '${join(REPO, 'node_modules/.bin/prettier')}' "$@"\n`,
    )
    const { steps } = await run([{ name: 'fix', command: red.fix ?? 'exit 9' }], {
      cwd: repo.root,
      budgetMs: 60_000,
      env: childEnv({ PATH: `${repo.bin}:${process.env.PATH ?? ''}` }),
    })
    expect(steps[0]?.status, red.fix).toBe('ok')
    const green = await lint(repo)
    expect(green.status, green.output).toBe('ok')
  }, 60_000)

  it('is ok beside unformatted files the change did not touch, ignored ones, deleted ones, links and files Prettier has no parser for', async () => {
    const repo = repoWithHead()
    write(repo.root, 'src/edited.ts', `${FORMATTED}export const c = 2\n`)
    write(repo.root, 'generated/client.ts', UNFORMATTED)
    write(repo.root, 'src/data.bin', 'a  b\n')
    symlinkSync('target.ts', join(repo.root, 'src/links/link.ts'))
    rmSync(join(repo.root, 'src/deleted.ts'))
    git(repo.root, 'add', '-A')
    git(repo.root, 'commit', '-q', '-m', 'change')
    rmSync(join(repo.root, 'src/before.ts'))

    const ok = await lint(repo)
    expect(ok.status, ok.output).toBe('ok')

    // The same tree with one of the ignored file's lines in a path that is not ignored.
    write(repo.root, 'src/client.ts', UNFORMATTED)
    const red = await lint(repo)
    expect([red.status, red.named], red.output).toEqual(['red', ['src/client.ts']])
  }, 60_000)

  it('judges no file on a root commit, where every file would count as changed', async () => {
    const repo = scratchRepo(BASE_FILES)
    const zeros = await gateCli(repo, ['--full', '--only', 'lint', '--base', '0'.repeat(40)])
    expect(zeros.code, zeros.output).toBe(0)
    // One commit later the parent is the base, and the same file is judged once it changes.
    write(repo.root, 'src/edited.ts', UNFORMATTED)
    git(repo.root, 'commit', '-qam', 'change')
    const parent = await gateCli(repo, ['--full', '--only', 'lint', '--base', '0'.repeat(40)])
    expect(parent.output).toContain('not formatted: src/edited.ts\n')
    expect(parent.code).toBe(1)
  }, 60_000)

  it('judges no formatting under GATE_FORMAT=off and says so, and judges it when the variable is unset', async () => {
    const repo = repoWithHead()
    write(repo.root, 'src/edited.ts', UNFORMATTED)
    const off = await lint(repo, undefined, { GATE_FORMAT: 'off' })
    expect([off.status, off.named], off.output).toEqual(['ok', []])
    expect(off.output).toMatch(/^lint: warning: formatting was not judged/m)
    const unset = await lint(repo)
    expect([unset.status, unset.named], unset.output).toEqual(['red', ['src/edited.ts']])
  }, 60_000)

  it('is red in the plain gate too, and red on an ESLint error when every file is formatted', async () => {
    const unformatted = repoWithHead()
    write(unformatted.root, 'src/edited.ts', UNFORMATTED)
    const plain = await lint(unformatted, [])
    expect([plain.status, plain.named], plain.output).toEqual(['red', ['src/edited.ts']])

    const failing = repoWithHead()
    writeFileSync(join(failing.bin, 'pnpm'), '#!/bin/sh\n[ "$1" = lint ] && exit 1\nexit 0\n')
    const eslintRed = await lint(failing)
    expect([eslintRed.status, eslintRed.named], eslintRed.output).toEqual(['red', []])
  }, 60_000)
})

// The plain gate's ESLint keeps its results between runs. ESLint's own key holds the configuration and each plugin's
// declared version, not the code installed, so the step's cache has to turn over when the installed packages do.
describe('the plain gate lints with a cache that hides no error', () => {
  const rule = (name: string): string =>
    `export default { meta: { name: 'house', version: '1.0.0' }, rules: { names: { create: (context) => ({
  Identifier(node) { if (node.name === '${name}') context.report({ node, message: 'refused ${name}' }) },
}) } } }\n`

  it('reports an error in an edited file, and one that only the newly installed rule finds in an unchanged file', async () => {
    const repo = scratchRepo({
      'package.json': '{ "name": "cache-scratch", "private": true, "type": "module" }\n',
      'eslint.config.js':
        "import house from './node_modules/house/index.js'\n\nexport default [{ plugins: { house }, rules: { 'house/names': 'error' } }]\n",
      'src/a.js': 'export const later = 1\n',
    })
    const install = (name: string): void => {
      write(repo.root, 'node_modules/house/index.js', rule(name))
      write(repo.root, 'node_modules/.pnpm/lock.yaml', `house: ${name}\n`)
    }
    writeFileSync(
      join(repo.bin, 'pnpm'),
      `#!/bin/sh\nshift\nexec '${join(REPO, 'node_modules/.bin/eslint')}' . "$@"\n`,
    )
    chmodSync(join(repo.bin, 'pnpm'), 0o755)
    const step = plan({ full: false, base: 'HEAD', changed: [], mutated: [] }).steps.find(
      (s) => s.name === 'lint',
    )!
    const verdict = async (): Promise<string> => {
      const logs: string[] = []
      const { steps } = await run([step], {
        cwd: repo.root,
        budgetMs: 60_000,
        log: (text) => logs.push(text),
        env: childEnv({ PATH: `${repo.bin}:${process.env.PATH ?? ''}` }),
      })
      return [steps[0]?.status, ...(logs.join('').match(/refused \w+/g) ?? [])].join(' ')
    }

    install('now')
    const seen = [await verdict()]
    write(repo.root, 'src/a.js', 'export const now = 1\n')
    seen.push(await verdict())
    write(repo.root, 'src/a.js', 'export const later = 1\n')
    seen.push(await verdict())
    install('later')
    seen.push(await verdict())
    expect(seen).toEqual(['ok', 'red refused now', 'ok', 'red refused later'])
  }, 60_000)
})
