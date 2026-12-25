import { v7 as uuidv7 } from 'uuid'
import type { CustomerField } from '@nymbalhq/config'
import {
  IDEMPOTENCY_KEY_HEADER,
  isValidIdempotencyKey,
  NymbalError,
  type Caller,
  type Logger,
  type RequestAuth,
  type RequestContext,
  type ResponseEnvelope,
  type ToolDefinition,
  type ToolResult,
  type ToolSurface,
} from '@nymbalhq/types'
import { cleanAgent } from '../agents/agent-name.js'
import type { ProposalRecord } from '../repositories/proposal.js'
import type { ProposalService } from '../services/proposal-service.js'
import { fail, renderError } from '../routes/envelope.js'
import { routeSchemas, type RouteSchema } from '../routes/schemas.js'
import { invalid, parseInput } from '../routes/validated-adapter.js'
import { scrubDeep } from '../settings/secret-set.js'
import { ProposalError, runKeyOf, sameArguments, type Executed, type Policy } from './proposals.js'
import { PARTS, partShape } from './registry.js'
import type { RecordedRoute, RouteTable } from './route-table.js'
import { withholdResult } from './withhold.js'

export type { Caller, ToolResult } from '@nymbalhq/types'

export interface InvokerDeps {
  table: RouteTable
  tools: ToolDefinition[]
  proposals: Pick<ProposalService, 'submit'>
  policy: Policy
  logger: Logger
  /** The customer fields an admin-scope tool's result never carries to the caller; [] sends them. */
  withhold: readonly CustomerField[]
}

/** The tool surface, and how a stored proposal is run through its route (for the proposal service, not for agents). */
export interface Invoker extends ToolSurface {
  execute(row: ProposalRecord, auth: RequestAuth | undefined): Promise<Executed>
}

const RANK = { public: 0, customer: 1, admin: 2 } as const

/** A guest reads its own order by an order key no tool argument carries yet, so the tool is listed for nobody. */
const UNLISTED = new Set(['orders_get'])

function levelOf(caller: Caller): number {
  if (!caller.auth?.userId) return RANK.public
  return caller.auth.roles?.includes('admin') === true ? RANK.admin : RANK.customer
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function resultOf(structured: Record<string, unknown>, isError: boolean): ToolResult {
  const clean = scrubDeep(structured)
  return {
    content: [{ type: 'text', text: JSON.stringify(clean) }],
    structuredContent: clean,
    ...(isError && { isError: true }),
  }
}

function refusal(code: string, message: string): ToolResult {
  return resultOf({ code, message }, true)
}

/**
 * MCP wants an object: an array answers `{ items }` with its `meta` beside them (a list's `total` or `nextCursor`), a
 * bare value `{ value }`, nothing `{}`.
 */
function structuredOf(data: unknown, meta: unknown): Record<string, unknown> {
  if (data === undefined) return {}
  if (Array.isArray(data)) {
    // The route's items are the data: a meta key named `items` never replaces them.
    const { items: _, ...rest } = isRecord(meta) ? meta : {}
    return { ...rest, items: data }
  }
  return isRecord(data) ? { ...data } : { value: data }
}

/** The status a route answered, and its error's code and message when it refused. */
function outcomeOf(envelope: ResponseEnvelope): Executed['outcome'] {
  if (envelope.status < 400) return { status: envelope.status }
  const body = isRecord(envelope.body) ? envelope.body : {}
  const error = isRecord(body['error']) ? body['error'] : {}
  return {
    status: envelope.status,
    ...(typeof error['code'] === 'string' && { code: error['code'] }),
    ...(typeof error['message'] === 'string' && { message: error['message'] }),
  }
}

function resultOfEnvelope(envelope: ResponseEnvelope, entry: RouteSchema): ToolResult {
  const body = isRecord(envelope.body) ? envelope.body : {}
  if (envelope.status >= 400) {
    const error = isRecord(body['error']) ? body['error'] : {}
    const context = isRecord(error['context']) ? error['context'] : {}
    return resultOf(
      {
        ...context,
        code: typeof error['code'] === 'string' ? error['code'] : `http.${envelope.status}`,
        message: typeof error['message'] === 'string' ? error['message'] : 'The route refused',
      },
      true,
    )
  }
  const structured = structuredOf(body['data'], body['meta'])
  for (const [argument, cookieName] of Object.entries(entry.handles ?? {})) {
    const set = envelope.cookies?.find((cookie) => cookie.name === cookieName)
    if (set !== undefined && set.value !== '') structured[`${argument}Handle`] = set.value
  }
  return resultOf(structured, false)
}

/**
 * The keys each part of a route declares, so a flat argument object can be split back into params, query and body.
 * A key no part declares goes where an HTTP client would have sent it (the body, or the query of a route without
 * one), so the route's own schema refuses or strips it as it does over HTTP.
 */
function splitArgs(
  entry: RouteSchema,
  args: Record<string, unknown>,
): Pick<RequestContext, 'params' | 'query' | 'body'> {
  const parts: Record<(typeof PARTS)[number], Record<string, unknown>> = {
    params: {},
    query: {},
    body: {},
  }
  const owner = new Map<string, (typeof PARTS)[number]>()
  for (const part of PARTS) {
    for (const key of Object.keys(partShape(entry[part]).object?.shape ?? {})) owner.set(key, part)
  }
  const transport = new Set([...Object.keys(entry.handles ?? {}), 'idempotencyKey'])
  const undeclared = entry.body === undefined ? 'query' : 'body'
  for (const [key, value] of Object.entries(args)) {
    const part = owner.get(key) ?? (transport.has(key) ? undefined : undeclared)
    if (part !== undefined) parts[part][key] = value
  }
  const { object, optional } = partShape(entry.body)
  const hasBody = Object.keys(parts.body).length > 0 || (object !== undefined && !optional)
  return {
    params: parts.params as RequestContext['params'],
    query: parts.query as RequestContext['query'],
    body: hasBody ? parts.body : undefined,
  }
}

function urlOf(path: string, params: Record<string, unknown>, query: Record<string, unknown>) {
  const filled = path.replace(/:([A-Za-z0-9_]+)/g, (whole, name: string) =>
    typeof params[name] === 'string' ? encodeURIComponent(params[name]) : whole,
  )
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    for (const one of Array.isArray(value) ? value : [value]) {
      if (typeof one === 'string') search.append(key, one)
    }
  }
  const qs = search.toString()
  return qs === '' ? filled : `${filled}?${qs}`
}

/**
 * The arguments a proposal keeps, as the route's schema parsed them, so a row holds only what will run; the handles'
 * values apart, the idempotency key on its own. `ignored` names each top-level argument the parse left out.
 */
function storedArgs(
  entry: RouteSchema,
  args: Record<string, unknown>,
  parsed: Pick<RequestContext, 'params' | 'query' | 'body'>,
) {
  const kept: Record<string, unknown> = {
    ...parsed.params,
    ...parsed.query,
    ...(isRecord(parsed.body) && parsed.body),
  }
  const handles: Record<string, string> = {}
  const ignored: string[] = []
  for (const [key, value] of Object.entries(args)) {
    if (key === 'idempotencyKey') continue
    if (Object.hasOwn(entry.handles ?? {}, key)) {
      if (typeof value === 'string' && value !== '') handles[key] = value
    } else if (!Object.hasOwn(kept, key)) ignored.push(key)
  }
  return {
    stored: { args: kept, ...(Object.keys(handles).length > 0 && { handles }) },
    ignored: ignored.length > 0 ? { ignored } : {},
  }
}

/**
 * Runs agent tools as the routes they are: each call is a request built from the arguments and handed to the
 * composed handler the HTTP adapter runs, so the gate, the schema, correlation, audit and idempotency hold for it as
 * for a request over HTTP. A command tool stops after the gate and the schema and becomes a proposal: an admin's is
 * kept for an admin to decide, a shopper's only when a policy approves it, and one a policy approves runs at once.
 */
export function createInvoker(deps: InvokerDeps): Invoker {
  const { table, tools, proposals, policy, logger, withhold } = deps
  const byName = new Map(tools.map((tool) => [tool.name, tool]))

  function contextOf(
    tool: ToolDefinition,
    entry: RouteSchema,
    args: Record<string, unknown>,
    caller: Caller,
    correlationId?: string,
  ) {
    const { params, query, body } = splitArgs(entry, args)
    const requestId = uuidv7()
    const correlation = correlationId ?? requestId
    const agent =
      caller.agent.version === undefined
        ? caller.agent.name
        : `${caller.agent.name}/${caller.agent.version}`
    const headers: RequestContext['headers'] = {
      'user-agent': agent,
      'x-nymbal-agent': caller.agent.name,
    }
    const cookies: Record<string, string> = {}
    for (const [argument, cookieName] of Object.entries(entry.handles ?? {})) {
      const handle = args[argument]
      if (typeof handle === 'string' && handle !== '') cookies[cookieName] = handle
    }
    const key = args['idempotencyKey']
    if (typeof key === 'string') headers[IDEMPOTENCY_KEY_HEADER] = key
    const ctx: RequestContext = {
      method: tool.route.method,
      path: tool.route.path,
      url: urlOf(tool.route.path, params, query),
      params,
      query,
      body,
      headers,
      cookies,
      // The bearer itself stays with the transport: a route that echoes its context cannot hand it back.
      ...(caller.auth !== undefined && {
        auth: {
          ...(caller.auth.userId !== undefined && { userId: caller.auth.userId }),
          ...(caller.auth.roles !== undefined && { roles: caller.auth.roles }),
        },
      }),
      requestId,
      correlationId: correlation,
      logger: logger.child({ requestId, correlationId: correlation, tool: tool.name }),
      ip: caller.ip ?? '127.0.0.1',
      agent: { name: caller.agent.name, withheld: withhold },
    }
    return ctx
  }

  function lookup(name: string) {
    // A tool listed for nobody is called by nobody: every tool that runs went through its route's admit.
    const tool = UNLISTED.has(name) ? undefined : byName.get(name)
    const key = tool && `${tool.route.method} ${tool.route.path}`
    const entry = key && routeSchemas[key]
    const route = key && table.get(key)
    return tool && entry && route ? { tool, entry, route } : undefined
  }

  async function run(route: RecordedRoute, ctx: RequestContext) {
    try {
      return await route.handler(ctx)
    } catch (err) {
      if (err instanceof NymbalError) return renderError(err)
      ctx.logger.error({ err }, 'tool handler threw')
      return fail('internal', 'Internal server error', 500)
    }
  }

  async function propose(
    tool: ToolDefinition,
    entry: RouteSchema,
    route: RecordedRoute,
    args: Record<string, unknown>,
    ctx: RequestContext,
    caller: Caller,
    proposeWrites: boolean,
  ): Promise<ToolResult> {
    const refused = route.gate?.(ctx)
    if (refused) return resultOfEnvelope(refused, entry)
    const parsed = parseInput(entry, ctx)
    if (!parsed.ok) return resultOfEnvelope(invalid(parsed.issues), entry)
    const { stored, ignored } = storedArgs(entry, args, parsed.ctx)
    const command = tool.route.command as string
    const admin = tool.scope === 'admin'
    // Only an admin write keeps a key (register.ts): a shopper's route drops it, and so does its proposal.
    const key = admin ? args['idempotencyKey'] : undefined
    if (key !== undefined && !(typeof key === 'string' && isValidIdempotencyKey(key))) {
      return refusal(
        'validation.failed',
        'idempotencyKey must be 1-128 characters of A-Z, a-z, 0-9, ".", "_", ":" and "-"',
      )
    }
    // `runKeyOf` gives a row its own such key: an agent's would answer for that row's run.
    if (key?.startsWith('proposal:')) {
      return refusal('validation.failed', 'idempotencyKey must not begin with "proposal:"')
    }
    const decider = proposeWrites ? null : policy(command)
    if (!admin && decider === null) {
      ctx.logger.info(
        { command, userId: caller.auth?.userId, agent: caller.agent },
        'agent proposal not kept: no policy approves it',
      )
      return resultOf({ status: 'proposed', id: null, tool: tool.name, command, ...ignored }, false)
    }
    const { view, executed } = await proposals.submit(
      {
        tool: tool.name,
        command,
        ...stored,
        ...(key !== undefined && { idempotencyKey: key }),
        caller,
        correlationId: ctx.correlationId,
        at: new Date().toISOString(),
      },
      decider,
      caller.auth,
    )
    if (executed !== undefined) return executed.result
    if (!sameArguments(view.args, stored.args)) {
      return resultOf(
        {
          code: 'idempotency.key_reused',
          message:
            'This idempotencyKey was already used with this tool for other arguments. Nothing was changed. Use a new key for a new write.',
          id: view.id,
        },
        true,
      )
    }
    // A row kept for a person stays a person's: a policy runs only the write its own call recorded.
    if (decider === null || view.status === 'pending') {
      return resultOf(
        { status: 'proposed', id: view.id, tool: tool.name, command, ...ignored },
        false,
      )
    }
    // Once approved as this caller (by its policy, or by this admin), the same request with the same key is the
    // route's own replay. Another admin's approval ran under that admin's id, where no replay would find it.
    const by = view.decision?.by
    const ranAsCaller =
      by?.kind === 'policy' || (by?.kind === 'admin' && by.id === caller.auth?.userId)
    if ((view.status === 'approved' || view.status === 'applied') && ranAsCaller) {
      return resultOfEnvelope(await run(route, ctx), entry)
    }
    const decided = new ProposalError('proposal.decided', view.id, view.status)
    return resultOf({ ...decided.context, code: decided.code, message: decided.message }, true)
  }

  return {
    list(caller) {
      const level = levelOf(caller)
      return tools.filter((tool) => RANK[tool.scope] <= level && !UNLISTED.has(tool.name))
    },

    async call(name, args, sent, options = {}) {
      // Cleaned before anything reads it: the name reaches the row, the request, the log and an order's source.
      const caller: Caller = { ...sent, agent: cleanAgent(sent.agent) }
      const found = lookup(name)
      if (found === undefined) return refusal('tool.unknown', `No tool is named ${name}`)
      if (args !== undefined && args !== null && !isRecord(args)) {
        return refusal('validation.failed', 'A tool takes its arguments as one object')
      }
      const { tool, entry, route } = found
      const ctx = contextOf(tool, entry, args ?? {}, caller, options.correlationId)
      const result =
        tool.kind === 'command'
          ? await propose(
              tool,
              entry,
              route,
              args ?? {},
              ctx,
              caller,
              options.proposeWrites === true,
            )
          : resultOfEnvelope(await run(route, ctx), entry)
      // By the route's scope, never the caller: a shopper's own data and public answers reach every caller whole.
      return tool.scope === 'admin' ? withholdResult(result, withhold) : result
    },

    async execute(row, auth) {
      const found = lookup(row.tool)
      if (found === undefined) {
        return {
          result: refusal('tool.unknown', `No tool is named ${row.tool}`),
          outcome: { status: 404, code: 'tool.unknown', message: `No tool is named ${row.tool}` },
        }
      }
      const { tool, entry, route } = found
      const caller: Caller = {
        ...(auth !== undefined && { auth }),
        agent: {
          name: row.agentName,
          ...(row.agentVersion !== null && { version: row.agentVersion }),
        },
      }
      const args = {
        ...row.args,
        ...row.handles,
        idempotencyKey: runKeyOf(row),
      }
      const envelope = await run(route, contextOf(tool, entry, args, caller, row.correlationId))
      return { result: resultOfEnvelope(envelope, entry), outcome: outcomeOf(envelope) }
    },
  }
}
