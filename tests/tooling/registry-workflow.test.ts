// Reads: .github/workflows/registry.yml, .github/workflows/nightly-trigger.yml
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parseYaml } from './workflow-yaml'

// The nightly's workflows, read for what each job may do: third-party adapter code runs in the certifying job, so
// the token that publishes the matrix must live somewhere else and only on `main`.

const REPO = fileURLToPath(new URL('../..', import.meta.url))

type Step = {
  name?: string
  uses?: string
  run?: string
  with?: Record<string, string>
}
type Job = {
  if?: string
  needs?: string | string[]
  permissions?: Record<string, string>
  steps: Step[]
}
type Workflow = { jobs: Record<string, Job> }

const workflow = (file: string): Workflow =>
  parseYaml(readFileSync(join(REPO, '.github', 'workflows', file), 'utf8')) as unknown as Workflow

const registry = (): Workflow => workflow('registry.yml')

const certifyingJobName = (w: Workflow): string =>
  Object.entries(w.jobs).find(([, job]) =>
    job.steps.some((step) => step.run?.includes('pnpm registry')),
  )![0]

const pagesJobs = (w: Workflow): [string, Job][] =>
  Object.entries(w.jobs).filter(([, job]) => job.permissions?.['pages'] === 'write')

/** Evaluates a job's `if` for a ref and a repository variable; only `==`, `&&` and `||` of those two. */
function runsFor(expression: string | undefined, ref: string, pagesVar: string): boolean {
  if (expression === undefined) return false
  const body = expression
    .trim()
    .replace(/^\$\{\{\s*/, '')
    .replace(/\s*\}\}$/, '')
  return body.split('||').some((alternative) =>
    alternative.split('&&').every((clause) => {
      const m = /^\s*(github\.ref|vars\.REGISTRY_PAGES)\s*(==|!=)\s*'([^']*)'\s*$/.exec(clause)
      if (m === null) throw new Error(`cannot read the job's condition: ${clause}`)
      const actual = m[1] === 'github.ref' ? ref : pagesVar
      return m[2] === '==' ? actual === m[3] : actual !== m[3]
    }),
  )
}

/** A path as the workflow spells it, with the runner's temp directory written one way. */
const samePath = (path: string | undefined): string | undefined =>
  path?.replace(/^"|"$/g, '').replace(/\$\{\{\s*runner\.temp\s*\}\}/g, '$RUNNER_TEMP')

describe('AC-19: the Pages token never sits beside third-party code, and only main publishes', () => {
  it('AC-19: the certifying job holds contents: read only and no secret, and exactly one other job holds pages: write', () => {
    const w = registry()
    const certifying = certifyingJobName(w)

    expect(w.jobs[certifying]!.permissions).toEqual({ contents: 'read' })
    expect(JSON.stringify(w.jobs[certifying])).not.toMatch(/secrets\.|GITHUB_TOKEN/)
    expect(
      pagesJobs(w)
        .map(([name]) => name)
        .filter((name) => name !== certifying),
    ).toHaveLength(1)
    expect(pagesJobs(w).map(([name]) => name)).not.toContain(certifying)
  })

  it('AC-19: the Pages job needs the certifying job and has no step but deploy-pages: no checkout and no run step', () => {
    const w = registry()
    const certifying = certifyingJobName(w)
    const job = pagesJobs(w)[0]?.[1]

    expect(job?.needs === undefined ? [] : [job.needs].flat()).toContain(certifying)
    expect(job?.steps.map((step) => step.uses?.split('@')[0])).toEqual(['actions/deploy-pages'])
    expect(job?.steps.filter((step) => step.run !== undefined)).toEqual([])
  })

  it('AC-19: the Pages job runs for the main ref with REGISTRY_PAGES true, and for no other ref or value', () => {
    const job = pagesJobs(registry())[0]?.[1]
    const cases = [
      ['refs/heads/main', 'true'],
      ['refs/heads/main', 'false'],
      ['refs/heads/main', ''],
      ['refs/heads/dev', 'true'],
      ['refs/heads/dev', ''],
    ] as const

    expect(cases.filter(([ref, value]) => runsFor(job?.if, ref, value))).toEqual([
      ['refs/heads/main', 'true'],
    ])
  })

  it('AC-19: the nightly trigger dispatches registry.yml on both dev and main', () => {
    const refs = workflow('nightly-trigger.yml')
      .jobs['dispatch']!.steps.flatMap((step) =>
        [...(step.run ?? '').matchAll(/gh workflow run registry\.yml --ref (\S+)/g)].map(
          (m) => m[1]!,
        ),
      )
      .sort()

    expect(refs).toEqual(['dev', 'main'])
  })

  it.each([
    { nightly: 'green at the head', sha: 'abc123', green: 'https://example.test/run/1', runs: [] },
    { nightly: 'not green at the head', sha: 'abc123', green: '', runs: ['dev'] },
    { nightly: 'unread: the head lookup fails', sha: null, green: '', runs: ['dev'] },
    { nightly: 'unread: the run lookup fails', sha: 'abc123', green: null, runs: ['dev'] },
  ])('the trigger, with the nightly $nightly, dispatches it on $runs', ({ sha, green, runs }) => {
    const script = workflow('nightly-trigger.yml')
      .jobs['dispatch']!.steps.map((step) => step.run ?? '')
      .find((run) => run.includes('nightly.yml'))!
    const dir = mkdtempSync(join(tmpdir(), 'nymbal-trigger-'))
    try {
      // A gh that answers the two lookups as the case says (null: it fails) and logs each dispatch.
      const answer = (text: string | null): string =>
        text === null ? 'exit 1' : `printf '%s' '${text}'`
      writeFileSync(
        join(dir, 'gh'),
        `#!/bin/sh
case "$1 $2" in
  "api repos/o/r/commits/dev") ${answer(sha)} ;;
  "run list") case "$*" in *"--commit abc123 --status success"*) ${answer(green)} ;; *) exit 9 ;; esac ;;
  "workflow run") echo "$*" >>"$LOG" ;;
  *) exit 9 ;;
esac
`,
      )
      chmodSync(join(dir, 'gh'), 0o755)
      const log = join(dir, 'log')
      writeFileSync(log, '')
      const r = spawnSync('bash', ['-e', '-c', script], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${dir}${delimiter}${process.env['PATH'] ?? ''}`,
          GH_REPO: 'o/r',
          LOG: log,
        },
      })
      expect(r.status, r.stderr).toBe(0)
      const dispatched = [
        ...readFileSync(log, 'utf8').matchAll(/^workflow run nightly\.yml --ref (\S+)$/gm),
      ].map((m) => m[1]!)
      expect(dispatched).toEqual(runs)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('AC-19: the certifying step passes --matrix at the path one restore and one save of a registry-matrix- cache both name', () => {
    const w = registry()
    const steps = w.jobs[certifyingJobName(w)]!.steps
    const passed = steps
      .map((step, index) => ({
        index,
        path: /--matrix[= ]+("[^"]+"|\S+)/.exec(step.run ?? '')?.[1],
      }))
      .filter((found) => found.path !== undefined)
    const cacheSteps = (action: string) =>
      steps
        .map((step, index) => ({ step, index }))
        .filter(
          ({ step }) =>
            step.uses?.startsWith(`actions/cache/${action}@`) &&
            step.with?.['key']?.startsWith('registry-matrix-'),
        )
    const restores = cacheSteps('restore')
    const saves = cacheSteps('save')

    expect(passed).toHaveLength(1)
    expect(restores).toHaveLength(1)
    expect(saves).toHaveLength(1)
    expect(samePath(restores[0]!.step.with?.['path'])).toBe(samePath(passed[0]!.path))
    expect(samePath(saves[0]!.step.with?.['path'])).toBe(samePath(passed[0]!.path))
    expect(restores[0]!.index).toBeLessThan(passed[0]!.index)
    expect(saves[0]!.index).toBeGreaterThan(passed[0]!.index)
  })
})
