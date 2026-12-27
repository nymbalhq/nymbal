// Reads: **
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { RECIPE_HOLDERS } from '../../packages/cli/src/recipes/holders'
import type { Slot } from '../../packages/types/src/index'
import {
  ADAPTER_CATALOGUE,
  conventionPackage,
  slotFolder,
} from '../../packages/config/src/adapter-names'
import { ADAPTER_NAMES, RETIRED_NAMES, ROOT, pnpmMembers } from './adapter-table'

// AC-3: every name the kernel and the CLI import is a workspace package. The workspace adapters are the catalogue's
// first-party entries at their convention names, and the recipe holders and the platform's manifest name a member
// whose manifest has that name; NON_SCAFFOLD_PACKAGES names no package missing from the workspace; every pending
// changeset's frontmatter keys are members. None of these names a retired name.

interface PlatformManifest {
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
}

const members = pnpmMembers()
const memberNames = new Set(members.map((m) => m.name))
const retired = new Set(RETIRED_NAMES)

/** The names in `names` that `changeset version` or an import would not find: not a member, or a retired name. */
const unresolved = (names: Iterable<string>): string[] =>
  [...names].filter((n) => !memberNames.has(n) || retired.has(n)).sort()

const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8')

const trackedFiles = (): string[] =>
  execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 << 20 })
    .split('\0')
    .filter(Boolean)

/** A pending changeset: `.changeset/<name>.md` with frontmatter (the README has none). */
const changesets = (): string[] =>
  trackedFiles().filter((f) => /^\.changeset\/[^/]+\.md$/.test(f) && read(f).startsWith('---\n'))

/** The package keys of a changeset's frontmatter, the names `changeset version` resolves. */
function frontmatterKeys(text: string): string[] {
  const end = text.indexOf('\n---', 4)
  return text
    .slice(4, end)
    .split('\n')
    .map((line) => /^\s*['"]?([^'":]+)['"]?\s*:/.exec(line)?.[1]?.trim())
    .filter((k): k is string => k !== undefined)
}

describe('AC-3: every package name the kernel and the CLI import is a workspace package', () => {
  it("AC-3: the workspace adapters at packages/adapters/<folder>/<provider> are exactly the catalogue's first-party entries, each named conventionPackage of the slot whose slotFolder is <folder>, and peering the catalogue's SDK and nothing else", () => {
    const slots = Object.keys(ADAPTER_CATALOGUE) as Slot[]
    const slotOf = new Map(slots.map((slot) => [slotFolder(slot), slot]))
    const workspace = members
      .filter((m) => /^packages\/adapters\/[^/]+\/[^/]+$/.test(m.dir))
      .map((m) => {
        const [, , folder = '', provider = ''] = m.dir.split('/')
        return { folder, provider, name: m.name, dir: m.dir }
      })
    const firstParty = slots.flatMap((slot) =>
      Object.entries(
        ADAPTER_CATALOGUE[slot] as Readonly<Record<string, { builtIn?: true; sdk?: string }>>,
      )
        .filter(([, entry]) => entry.builtIn !== true)
        .map(([provider, entry]) => ({ slot, provider, sdk: entry.sdk })),
    )

    expect(workspace.map((w) => `${w.folder}/${w.provider}`).sort()).toEqual(
      firstParty.map((e) => `${slotFolder(e.slot)}/${e.provider}`).sort(),
    )
    const misnamed = workspace
      .filter((w) => {
        const slot = slotOf.get(w.folder)
        return slot === undefined || w.name !== conventionPackage(slot, w.provider)
      })
      .map((w) => `${w.dir}: ${w.name}`)
    expect(misnamed).toEqual([])
    const wrongSdk = firstParty
      .map((e) => {
        const dir = `packages/adapters/${slotFolder(e.slot)}/${e.provider}`
        const peers = Object.keys(
          (JSON.parse(read(`${dir}/package.json`)) as PlatformManifest).peerDependencies ?? {},
        ).filter((name) => !name.startsWith('@nymbalhq/'))
        return { dir, peers, sdk: e.sdk === undefined ? [] : [e.sdk] }
      })
      .filter((e) => JSON.stringify(e.peers) !== JSON.stringify(e.sdk))
    expect(wrongSdk).toEqual([])
    expect(workspace.length).toBe(ADAPTER_NAMES.length)
  })

  it('AC-3: every recipe holder is a member by that name', () => {
    expect(unresolved(Object.values(RECIPE_HOLDERS))).toEqual([])
  })

  it("AC-3: every @nymbalhq name the platform's manifest lists is a member, every first-party adapter among its devDependencies", () => {
    const platform = JSON.parse(read('packages/platform/package.json')) as PlatformManifest
    const names = [platform.dependencies, platform.devDependencies, platform.peerDependencies]
      .flatMap((field) => Object.keys(field ?? {}))
      .filter((n) => n.startsWith('@nymbalhq/'))

    expect(unresolved(names)).toEqual([])
    expect(ADAPTER_NAMES.filter((n) => platform.devDependencies?.[n] === undefined)).toEqual([])
  })

  it('AC-3: NON_SCAFFOLD_PACKAGES names only members, every first-party adapter among them', async () => {
    const { NON_SCAFFOLD_PACKAGES } = (await import(
      join(ROOT, 'packages/create-app/scripts/sync-scaffold.mjs')
    )) as { NON_SCAFFOLD_PACKAGES: ReadonlySet<string> }
    const names = [...NON_SCAFFOLD_PACKAGES]

    expect(unresolved(names)).toEqual([])
    expect(ADAPTER_NAMES.filter((n) => !names.includes(n))).toEqual([])
  })

  it('AC-3: every pending changeset names only members in its frontmatter', () => {
    const files = changesets()
    const wrong = files.flatMap((f) =>
      unresolved(frontmatterKeys(read(f))).map((n) => `${basename(f)}: ${n}`),
    )
    const keys = files.flatMap((f) => frontmatterKeys(read(f)))

    expect(wrong).toEqual([])
    // The frontmatter parse read something: every changeset names at least one package, but an empty one
    // (`changeset --empty`, whose frontmatter has no line), which names none.
    const empty = (f: string): boolean => /^---\n---(\n|$)/.test(read(f))
    expect(files.filter((f) => !empty(f) && frontmatterKeys(read(f)).length === 0)).toEqual([])
    expect(keys.length).toBeGreaterThanOrEqual(files.filter((f) => !empty(f)).length)
  })
})
