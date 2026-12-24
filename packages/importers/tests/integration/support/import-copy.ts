import type { AiAdapter, ProposalView } from '@nymbalhq/types'
import { createLogger } from '@nymbalhq/platform'
import { createHttpServer } from '../../../../http/dist/index.js'
import { freePort } from '../../../../../tests/support/ports.js'
import { groundedCopy } from './ai-copy.js'
import { importDeps, type StoreApp } from './store-app.js'

// What the tests of copy an import proposes share: the store served over HTTP, so that an approval has the routes it
// runs through and the shop's API can be read; the proposals as a second connection reads them; and a model whose
// answers a test can cut short, as a process stopped there leaves them. Nothing here knows how a proposal is made.

export const IMPORTER = 'role:import'
export const ADMIN = { userId: 'admin-acceptance', roles: ['admin'] }

export interface Served {
  get<T>(path: string): Promise<T>
  stop(): Promise<void>
}

/** The store's API on a port of its own; `env.close()` stops the app, `stop` only the server. */
export async function serveStore(env: StoreApp): Promise<Served> {
  const port = await freePort()
  const http = createHttpServer({
    config: { ...env.config, http: { ...env.config.http, port, host: '127.0.0.1' } },
    logger: createLogger({ pretty: false, level: 'silent' }),
    documentStore: env.app.platform.documentStore,
    version: '0.0.0',
    network: env.app.network,
  })
  await env.app.attachHttp(http.adapter)
  await http.start()
  return {
    async get<T>(path: string) {
      const res = await fetch(`http://127.0.0.1:${port}${path}`)
      const body = (await res.json()) as { data: T }
      if (res.status !== 200) throw new Error(`GET ${path}: ${res.status} ${JSON.stringify(body)}`)
      return body.data
    },
    stop: () => http.stop(),
  }
}

export interface CopyRow {
  id: string
  productId: string
  proposer: string | null
  status: ProposalView['status']
  decidedBy: string | null
  reason: string | null
}

/** Every proposal about a product, oldest first; only those of `proposer` when it is given. */
export function proposalsOf(env: StoreApp, proposer?: string): CopyRow[] {
  return env
    .rows<CopyRow>(
      `SELECT id, json_extract(args, '$.id') AS productId, proposer_id AS proposer, status,
         decided_by AS decidedBy, reason FROM proposals ORDER BY created_at, id`,
    )
    .filter((r) => proposer === undefined || r.proposer === proposer)
}

export type Answered = { name: string; run: number; passed: boolean }

/**
 * A model answering each product by its name with copy that passes every check (worded for the run, so two runs' copy
 * differs), or, for the names `refused` holds in the first run, with copy that claims what no product states. After
 * `stopAfter` answers every request is held for good; `stopped` resolves at the first.
 */
export function copyModel(opts: { refused?: ReadonlySet<string> } = {}) {
  const answered: Answered[] = []
  const state = { run: 1, left: Infinity }
  let reached: () => void = () => undefined
  const ai = {
    kind: 'ai',
    async complete() {
      throw new Error('enrichment asks through chat')
    },
    async chat(messages: ReadonlyArray<{ role: string; content?: string }>) {
      const { run } = state
      if (state.left <= 0) {
        reached()
        return new Promise(() => undefined)
      }
      state.left -= 1
      const name = /^Name: (.*)$/m.exec(messages.map((m) => m.content ?? '').join('\n'))?.[1] ?? ''
      const passed = run > 1 || opts.refused?.has(name) !== true
      answered.push({ name, run, passed })
      return {
        text: JSON.stringify(
          passed
            ? copyOfRun(name, run)
            : { ...copyOfRun(name, run), description: 'Handmade in Italy.' },
        ),
        stopReason: 'end',
        usage: { inputTokens: 1, outputTokens: 1 },
        model: 'scripted',
        toolCalls: [],
      }
    },
  } as unknown as AiAdapter
  return {
    ai,
    answered,
    /** Starts run `run`, whose requests are held once `stopAfter` have been answered. */
    startRun(run: number, stopAfter = Infinity): { stopped: Promise<void> } {
      state.run = run
      state.left = stopAfter
      return { stopped: new Promise<void>((resolve) => (reached = resolve)) }
    },
  }
}

const RUN_WORDS = ['', 'plainly put', 'simply put']

/** The copy `copyModel` answers for a product in a run. */
export const copyOfRun = (name: string, run: number) => ({
  ...groundedCopy(name),
  description: `The ${name}, ${RUN_WORDS[run] ?? 'as shown'}.`,
})

export const withAi = (env: StoreApp, ai: AiAdapter | null) => ({
  ...importDeps(env),
  adapters: { ai, reviews: env.app.adapters.reviews },
})
