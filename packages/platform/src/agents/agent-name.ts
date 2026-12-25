import type { Caller } from '@nymbalhq/types'

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function profileHost(meta: unknown): string | undefined {
  if (!isObject(meta)) return undefined
  const agent = meta['ucp-agent']
  if (!isObject(agent)) return undefined
  const profile = agent['profile']
  if (typeof profile !== 'string' || !URL.canParse(profile)) return undefined
  const { host } = new URL(profile)
  return host === '' ? undefined : host
}

/**
 * The name a UCP call travels under: the host of the platform profile its `meta` names, else the MCP client's name,
 * else `mcp-client`. Both arguments come from the agent, so anything malformed falls through rather than throws.
 */
export function agentNameOf(meta: unknown, clientInfo: unknown): string {
  const host = profileHost(meta)
  if (host !== undefined) return host
  const name = isObject(clientInfo) ? clientInfo['name'] : undefined
  return typeof name === 'string' && name !== '' ? name : 'mcp-client'
}

/**
 * What a client's name keeps: letters and digits of any script, a space and `. _ - / + @ : ( )`, less the characters
 * that draw nothing (U+3164 is a letter that shows as a blank).
 */
const DROPPED = /\p{Default_Ignorable_Code_Point}|[^\p{L}\p{N} ._\-/+@:()]/gu

/** `text` with what a name drops left out, runs of spaces made one, cut at `limit` code points and trimmed. */
function cleaned(text: string, limit: number): string {
  const kept = text.replace(DROPPED, '').replace(/ +/g, ' ').trim()
  return [...kept].slice(0, limit).join('').trim()
}

/**
 * The name and version a client gives itself, made safe to show beside what it asks for: one line, read left to right,
 * at most 64 code points of name and 32 of version. A name with nothing left is `mcp-client`, a version none.
 */
export function cleanAgent(agent: Caller['agent']): Caller['agent'] {
  const name = cleaned(agent.name, 64)
  const version = agent.version === undefined ? '' : cleaned(agent.version, 32)
  return { name: name === '' ? 'mcp-client' : name, ...(version !== '' && { version }) }
}
