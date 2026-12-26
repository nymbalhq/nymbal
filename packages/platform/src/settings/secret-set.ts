import { SECRET_MIN_LENGTH, type Logger } from '@nymbalhq/types'
import { FREE_TEXT_EMAIL } from '../customer-fields.js'
import { isQueryError } from '../db/query-error.js'

// Every secret value the process has decrypted or been given through Settings, with its base64 forms, longest first so
// a value that contains another is replaced whole. Process-wide: a logger built anywhere scrubs what any store holds.
const secrets = new Set<string>()
let ordered: string[] = []
// Whether some form holds the mask character: only such a secret can be rebuilt by a mask and the text beside it.
let maskable = false

const MASK = '***'

/** Adds a value, and its base64 and base64url, to the set every scrub removes. Short values are not scrubbed. */
export function addSecret(value: string): void {
  if (value.length < SECRET_MIN_LENGTH) return
  const bytes = Buffer.from(value, 'utf8')
  for (const form of [value, bytes.toString('base64'), bytes.toString('base64url')]) {
    secrets.add(form)
    if (form.includes('*')) maskable = true
  }
  ordered = [...secrets].sort((a, b) => b.length - a.length)
}

/** `text` with every secret in the set replaced by `***`. */
export function scrub(text: string): string {
  // A secret holding `*` can be rebuilt from a mask and the text beside it (`*abcdefgh` then `abcdefgh` becomes
  // `***abcdefgh`), so while such a secret is registered, passes repeat until one replaces nothing. Every form is
  // longer than the mask, so each replacement shortens the text and the loop ends. Without one, a mask holds no
  // secret's character at its edges and one pass is enough.
  let out = text
  for (;;) {
    let replaced = false
    for (const secret of ordered) {
      if (!out.includes(secret)) continue
      out = out.split(secret).join(MASK)
      replaced = true
    }
    if (!replaced || !maskable) return out
  }
}

const MAX_DEPTH = 16

/**
 * A copy of `value` with every string scrubbed, deeply: plain objects, arrays, Maps, Sets and errors (their own
 * properties, message, stack and cause, keeping the prototype so serializers still see an error). Other class
 * instances are kept as they are.
 * A Map's object keys come back as new (scrubbed) objects, so a lookup by the original key object misses on the copy.
 */
export function scrubDeep<T>(value: T): T {
  if (ordered.length === 0) return value
  return copy(value, 0, new WeakMap(), scrub) as T
}

/**
 * Copies `value` the way `scrubDeep` does, with `text` made of every string and key. Given `errors`, it gathers there
 * every error it meets, and a failed statement's error loses its bound values.
 */
function copy(
  value: unknown,
  depth: number,
  seen: WeakMap<object, unknown>,
  text: (s: string) => string,
  errors?: Error[],
): unknown {
  if (typeof value === 'string') return text(value)
  if (typeof value !== 'object' || value === null || depth > MAX_DEPTH) return value
  const known = seen.get(value)
  if (known !== undefined) return known
  const inner = (item: unknown): unknown => copy(item, depth + 1, seen, text, errors)
  if (Array.isArray(value)) {
    const out: unknown[] = []
    seen.set(value, out)
    for (const item of value) out.push(inner(item))
    return out
  }
  if (value instanceof Error) {
    const out = Object.create(Object.getPrototypeOf(value) as object) as Record<
      PropertyKey,
      unknown
    >
    seen.set(value, out)
    errors?.push(value)
    const keys = new Set<PropertyKey>([...Reflect.ownKeys(value), 'message', 'stack', 'cause'])
    if (errors !== undefined && isQueryError(value)) keys.delete('params')
    for (const key of keys) {
      const own = Object.getOwnPropertyDescriptor(value, key)
      const held = (value as unknown as Record<PropertyKey, unknown>)[key]
      if (own === undefined && held === undefined) continue
      Object.defineProperty(out, key, {
        value: inner(held),
        enumerable: own?.enumerable ?? false,
        writable: true,
        configurable: true,
      })
    }
    return out
  }
  if (value instanceof Map) {
    const out = new Map<unknown, unknown>()
    seen.set(value, out)
    for (const [key, held] of value) out.set(inner(key), inner(held))
    return out
  }
  if (value instanceof Set) {
    const out = new Set<unknown>()
    seen.set(value, out)
    for (const member of value) out.add(inner(member))
    return out
  }
  const proto = Object.getPrototypeOf(value) as object | null
  if (proto !== Object.prototype && proto !== null) return value
  const out: Record<string, unknown> = {}
  seen.set(value, out)
  for (const [key, held] of Object.entries(value)) out[text(key)] = inner(held)
  return out
}

const PARAMS_AT = '\nparams: '
const ADDRESS_REMOVED = '[address removed]'

/**
 * How each string of a record holding `errors` is cleaned: a failed statement's values cut, then the store's secrets,
 * then every address-shaped string. A failed statement's message is replaced by its cut form by its exact text, never
 * by a pattern, since a bound value can hold a line break, `$&` or what looks like a stack frame, so the stack's frames
 * stay. Text that still holds the mark of the values, such as a statement's message thrown again in a new error, is
 * cut there, frames and all.
 */
function cleanerFor(errors: Error[]): (s: string) => string {
  const cuts = new Map<string, string>()
  for (const err of errors) {
    if (isQueryError(err) && typeof err.message === 'string')
      cuts.set(err.message, err.message.split(PARAMS_AT)[0]!)
  }
  const longestFirst = [...cuts].sort(([a], [b]) => b.length - a.length)
  return (s) => {
    let out = s
    for (const [message, cut] of longestFirst) out = out.split(message).join(cut)
    return scrub(out.split(PARAMS_AT)[0]!).replace(FREE_TEXT_EMAIL, ADDRESS_REMOVED)
  }
}

/**
 * `logger` with every record scrubbed on the way in: the object, the message and every child's bindings. A record that
 * holds an error has every string in it cleaned further (`cleanerFor`), since an error's text and the text copied from
 * it can quote a shopper's address or a statement's values; any other line, such as a mail printed for a developer,
 * keeps them.
 */
export function scrubbingLogger(logger: Logger): Logger {
  const at =
    (level: 'trace' | 'debug' | 'info' | 'warn' | 'error') =>
    (obj: unknown, msg?: string): void => {
      const errors: Error[] = []
      let record = copy(obj, 0, new WeakMap(), scrub, errors)
      let text = scrub
      if (errors.length > 0) {
        text = cleanerFor(errors)
        record = copy(obj, 0, new WeakMap(), text, errors)
      }
      if (msg === undefined) logger[level](record)
      else logger[level](record, text(msg))
    }
  return {
    trace: at('trace'),
    debug: at('debug'),
    info: at('info'),
    warn: at('warn'),
    error: at('error'),
    child: (bindings) => scrubbingLogger(logger.child(scrubDeep(bindings))),
  }
}
