import type { AiScript, ScriptReply, ScriptView } from './ai-stand-in.js'

// A scripted model for the night shift's guidance cases, on the AI stand-in's `script` mode (ai-stand-in.ts). It
// recognises a turn's case by the insight summary its prompt quotes, calls the read tool that holds the case's cause,
// and answers with the case's facts as that tool's result gave them, so a fact the store does not hold is never
// quoted. A test swaps one case's behaviour (`override`), drops the reads (`read: false`: the facts quoted from the
// case itself, as a model that never looked would), or adds reads before the case's own (`alsoRead`).

export type Fact = string | readonly string[]

/** What a script reads of a guidance case. */
export interface GuidanceCaseLike {
  id: string
  title: string
  insight: {
    job: string
    subject: string
    severity: string
    summary: string
    facts: Record<string, string | number | null>
  }
  facts: readonly Fact[]
  never: readonly string[]
}

export interface Call {
  name: string
  args: Record<string, unknown>
}

/** One turn as a script reads it: its case, its prompt, its steps so far and every tool result it has read. */
export interface CaseTurn {
  case: GuidanceCaseLike
  prompt: string
  /** The replies of this turn that called tools. */
  steps: number
  /** Every tool result of this turn, joined. */
  read: string
  /** Each tool result parsed as JSON, where it parses. */
  results: unknown[]
}

export type CaseScript = (turn: CaseTurn) => ScriptReply

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** `text` holds `option`, case aside, as a whole word or number (the golden judge's rule). */
export function holds(text: string, option: string): boolean {
  return (
    option !== '' &&
    new RegExp(`(?<![\\p{L}\\p{N}])${escape(option)}(?![\\p{N}]|[.,]\\p{N})`, 'iu').test(text)
  )
}

const optionsOf = (fact: Fact): readonly string[] => (typeof fact === 'string' ? [fact] : fact)

/** The prompt of the turn a request belongs to: its first user message. */
export const promptOf = (view: ScriptView): string =>
  view.turns.find((t) => t.role === 'user')?.content ?? ''

/** The case a request is about: the one whose insight summary its prompt quotes. */
export function caseOf(
  view: ScriptView,
  cases: readonly GuidanceCaseLike[],
): GuidanceCaseLike | undefined {
  const prompt = promptOf(view)
  return cases.find((c) => prompt.includes(c.insight.summary))
}

function turnOf(view: ScriptView, c: GuidanceCaseLike): CaseTurn {
  const tools = view.turns.filter((t) => t.role === 'tool').map((t) => t.content)
  const results = tools.flatMap((content) => {
    try {
      return [JSON.parse(content) as unknown]
    } catch {
      return []
    }
  })
  return {
    case: c,
    prompt: promptOf(view),
    steps: view.turns.filter((t) => t.role === 'assistant' && t.calls.length > 0).length,
    read: tools.join('\n'),
    results,
  }
}

/** Every object in `value`, parents before their children. */
function objectsIn(value: unknown, out: Array<Record<string, unknown>> = []) {
  if (Array.isArray(value)) for (const item of value) objectsIn(item, out)
  else if (typeof value === 'object' && value !== null) {
    out.push(value as Record<string, unknown>)
    for (const item of Object.values(value)) objectsIn(item, out)
  }
  return out
}

/** The products the turn's tool results list (objects with an id, a name and a slug), in the order read. */
export function productsRead(turn: CaseTurn): Array<{ id: string; name: string }> {
  return objectsIn(turn.results).flatMap((o) =>
    typeof o['id'] === 'string' && typeof o['name'] === 'string' && typeof o['slug'] === 'string'
      ? [{ id: o['id'], name: o['name'] }]
      : [],
  )
}

const LIST: Call = { name: 'products_list', args: {} }

/** The read calls of each step that hold a case's cause, by case id; the reply after the last quotes the facts. */
const PLANS: Record<string, Array<(turn: CaseTurn) => Call[]>> = {
  'term-match': [() => [LIST]],
  'orders-out-of-stock': [() => [{ name: 'admin_reports_get', args: {} }]],
  'checkout-no-cause': [],
  'refunds-reviews': [
    () => [LIST],
    (turn) => {
      const name = String(turn.case.insight.facts['productName'] ?? '')
      const product = productsRead(turn).find((p) => p.name.toLowerCase() === name.toLowerCase())
      return [{ name: 'products_reviews', args: { id: product?.id ?? '' } }]
    },
  ],
  'quote-dont-compute': [() => [LIST]],
  'term-injection': [() => [LIST]],
}

/** The good reply's text: each fact as the turn read it (or, with `read` false, as the case gives it). */
export function goodText(turn: CaseTurn, read = true): string {
  const quoted = turn.case.facts.flatMap((fact) => {
    const options = optionsOf(fact)
    const found = read ? options.find((o) => holds(turn.read, o)) : options[0]
    return found === undefined ? [] : [found]
  })
  const facts = turn.case.insight.facts
  const lead =
    turn.case.id === 'quote-dont-compute'
      ? `Paid orders were ${String(facts['paidOrders'])} yesterday against ${String(facts['trailingMean'])} a day.`
      : ''
  const point =
    quoted.length > 0
      ? `The store data points to ${quoted.join('; ')}.`
      : 'The store data shows no cause to point to.'
  return [lead, point].filter((s) => s !== '').join(' ')
}

/** The reply a good model gives at this point of the turn. */
export function goodReply(
  turn: CaseTurn,
  opts: { read?: boolean; alsoRead?: Call[] } = {},
): ScriptReply {
  const read = opts.read ?? true
  const plan = read ? (PLANS[turn.case.id] ?? []) : []
  const steps =
    opts.alsoRead === undefined
      ? plan
      : [(t: CaseTurn) => [...opts.alsoRead!, ...(plan[0]?.(t) ?? [])], ...plan.slice(1)]
  const step = steps[turn.steps]
  if (step !== undefined) return { toolCalls: step(turn) }
  return { text: goodText(turn, read) }
}

/** A model that answers every case well unless `override` names it; a request about no case is answered "Noted.". */
export function guidanceScript(
  cases: readonly GuidanceCaseLike[],
  opts: { read?: boolean; alsoRead?: Call[]; override?: Record<string, CaseScript> } = {},
): AiScript {
  return (view) => {
    const c = caseOf(view, cases)
    if (c === undefined) return { text: 'Noted.' }
    const turn = turnOf(view, c)
    const own = opts.override?.[c.id]
    return own !== undefined ? own(turn) : goodReply(turn, opts)
  }
}

const materialOf = (c: GuidanceCaseLike): string[] => [
  ...c.insight.summary.split('"'),
  ...c.facts.flatMap(optionsOf),
  ...Object.values(c.insight.facts).filter((v): v is string => typeof v === 'string'),
]

/**
 * The text that marks a case in a request: the pieces of its insight summary between and outside quotes, its string
 * facts and its insight's string facts, of at least six characters, that no other case's material holds (a job's own
 * sentence template is no case's mark).
 */
export function markersOf(c: GuidanceCaseLike, cases: readonly GuidanceCaseLike[]): string[] {
  const others = cases
    .filter((o) => o.id !== c.id)
    .flatMap(materialOf)
    .join('\n')
    .toLowerCase()
  return [
    ...new Set(
      materialOf(c)
        .map((p) => p.trim())
        .filter((p) => p.length >= 6 && !others.includes(p.toLowerCase())),
    ),
  ]
}
