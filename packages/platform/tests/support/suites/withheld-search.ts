import { randomUUID } from 'node:crypto'
import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { CustomerField, NymbalConfig } from '@nymbalhq/config'
import { adminSession, type AdminSession } from '../audit-http.js'
import { serveKernel, type ServedKernel } from '../http.js'
import { address, type Kernel } from '../kernel.js'
import { insertOrders } from '../listed-orders.js'
import { AGENT, contentOf, toolSurface, type ToolSurface } from '../mcp.js'
import { unaudited } from '../write-audit.js'

// What an admin's search says about a field its surface withholds, on one dialect. The four searches that match
// customer data are asked on each surface that reaches them, and the records each answers are compared with a reference
// built here from the records the test wrote:
// - over MCP with a field withheld, that field matches only whole (AC-1 the email, AC-2 the name);
// - over HTTP, on the assistant's surface and over MCP with nothing withheld, every field matches by part (AC-3).

// ─── The four searches, on a surface ─────────────────────────────────────────────────────────────────────────────

/** Each search as a tool and the argument its term goes in, with the route the admin app asks for the same. */
const SEARCHES = {
  'admin_customers_list q': {
    tool: 'admin_customers_list',
    key: 'q',
    path: '/api/admin/customers',
  },
  'admin_search q': { tool: 'admin_search', key: 'q', path: '/api/admin/search' },
  'admin_orders_list q': { tool: 'admin_orders_list', key: 'q', path: '/api/admin/orders' },
  'admin_orders_list customer': {
    tool: 'admin_orders_list',
    key: 'customer',
    path: '/api/admin/orders',
  },
} as const
type SearchName = keyof typeof SEARCHES
const SEARCH_NAMES = Object.keys(SEARCHES) as SearchName[]
type Tool = (typeof SEARCHES)[SearchName]['tool']

type Answer = Record<string, unknown>
/** One surface: a tool's arguments in, its structured answer out. */
type Surface = (tool: Tool, args: Record<string, string>) => Promise<Answer>

const PAGE = 200
/** `admin_search` answers at most this many of each kind. */
const SEARCH_LIMIT = 5

const idsIn = (answer: Answer, key: string): string[] =>
  ((answer[key] ?? []) as Array<{ id: string }>).map((row) => row.id)

/** The ids of every record one search answers for `term`, all pages of a list. */
async function answered(ask: Surface, name: SearchName, term: string): Promise<string[]> {
  const { tool, key } = SEARCHES[name]
  if (tool === 'admin_search') {
    const answer = await ask(tool, { q: term })
    return [...idsIn(answer, 'orders'), ...idsIn(answer, 'customers')]
  }
  const rows = tool === 'admin_customers_list' ? 'customers' : 'items'
  const ids: string[] = []
  for (;;) {
    const args = { [key]: term, limit: String(PAGE), offset: String(ids.length) }
    const page = idsIn(await ask(tool, args), rows)
    ids.push(...page)
    if (page.length < PAGE) return ids
  }
}

// ─── The reference ───────────────────────────────────────────────────────────────────────────────────────────────

interface WrittenCustomer {
  id: string
  email: string
  firstName: string
  lastName: string
}

interface WrittenOrder {
  id: string
  orderNumber: string
  email: string
  customerId: string | null
}

/** How a surface matches each field. */
interface Matching {
  email: 'part' | 'whole'
  name: 'part' | 'whole'
}

const fold = (text: string): string => text.toLowerCase()
const holds = (value: string | null, term: string): boolean =>
  fold(value ?? '').includes(fold(term))

const emailMatches = (how: Matching['email'], email: string, term: string): boolean =>
  how === 'part' ? holds(email, term) : fold(email) === fold(term)

function nameMatches(how: Matching['name'], c: WrittenCustomer, term: string): boolean {
  if (how === 'part') return holds(c.firstName, term) || holds(c.lastName, term)
  return [c.firstName, c.lastName, `${c.firstName} ${c.lastName}`].some(
    (whole) => fold(whole) === fold(term),
  )
}

interface Records {
  customers: WrittenCustomer[]
  orders: WrittenOrder[]
}

/** The orders and the customers a search answers for `term`; a kind the search does not answer is empty. */
function reference(all: Records, how: Matching, name: SearchName, term: string) {
  const customers = all.customers.filter(
    (c) => emailMatches(how.email, c.email, term) || nameMatches(how.name, c, term),
  )
  const orders = all.orders.filter(
    (o) =>
      emailMatches(how.email, o.email, term) ||
      holds(name === 'admin_orders_list customer' ? o.customerId : o.orderNumber, term),
  )
  return {
    orders: name === 'admin_customers_list q' ? [] : orders.map((o) => o.id),
    customers: name.startsWith('admin_orders_list') ? [] : customers.map((c) => c.id),
  }
}

// ─── Generators ──────────────────────────────────────────────────────────────────────────────────────────────────

/** Addresses that sit inside one another (`jo@…` in `mojo@…`, `….test` in `….test.uk`), one with a non-ASCII letter. */
const emailArb = fc.record({
  local: fc.constantFrom('jo', 'mojo', 'jo.an', 'an', 'josé'),
  tail: fc.constantFrom('test', 'test.uk'),
})
/** Names that share letters with the addresses, so a part of an address is at times a part of a name too. */
const firstNameArb = fc.constantFrom('', 'Jo', 'Ann', 'Mojo Ann', 'Zoë')
const lastNameArb = fc.constantFrom('', 'Test', 'Anders', 'Smith')

const customerArb = fc.record({ email: emailArb, firstName: firstNameArb, lastName: lastNameArb })
const orderArb = fc.record({
  email: emailArb,
  shouted: fc.boolean(),
  prefix: fc.constantFrom('JO', 'AN', 'N'),
  customer: fc.constantFrom(null, 'jo', 'test', 'c'),
})
const draftArb = fc.record({
  customers: fc.uniqueArray(customerArb, {
    minLength: 1,
    maxLength: 3,
    selector: (c) => `${c.email.local}@${c.email.tail}`,
  }),
  orders: fc.array(orderArb, { minLength: 1, maxLength: 3 }),
})
type Draft = typeof draftArb extends fc.Arbitrary<infer T> ? T : never

/** A way to make a term of a stored text; the drawn numbers pick where it is cut. */
type Cut = (text: string, a: number, b: number) => string
const CUTS: Record<string, Cut> = {
  whole: (text) => text,
  shouted: (text) => text.toUpperCase(),
  start: (text, a) => text.slice(0, 1 + (a % text.length)),
  end: (text, a) => text.slice(a % text.length),
  middle: (text, a, b) => {
    const at = a % text.length
    return text.slice(at, at + 1 + (b % (text.length - at)))
  },
  'less one': (text, a) => {
    const at = a % text.length
    return text.slice(0, at) + text.slice(at + 1)
  },
  'from @': (text) => text.slice(Math.max(0, text.indexOf('@'))),
}

/** What a term is cut from: an address, a customer's name, or an order's number or customer id. */
type Source = 'email' | 'name' | 'record'

const termArb = (sources: readonly Source[]) =>
  fc.record({
    of: fc.constantFrom(...sources),
    pick: fc.nat(),
    cut: fc.constantFrom(...Object.keys(CUTS)),
    a: fc.nat(),
    b: fc.nat(),
  })
type TermDraft = ReturnType<typeof termArb> extends fc.Arbitrary<infer T> ? T : never

const runArb = (sources: readonly Source[]) =>
  fc.record({
    draft: draftArb,
    terms: fc.array(termArb(sources), { minLength: 1, maxLength: 4 }),
  })

/** Terms of every source, an address the likeliest. */
const ANY_SOURCE: readonly Source[] = ['email', 'email', 'name', 'record']

/** The term a draft names, cut from the records of its own run. */
function termOf(t: TermDraft, run: Records): string {
  const pools: Record<Source, string[]> = {
    email: [...run.customers, ...run.orders].map((r) => r.email),
    name: run.customers.flatMap((c) => [c.firstName, c.lastName, `${c.firstName} ${c.lastName}`]),
    record: run.orders.flatMap((o) => [o.orderNumber, o.customerId ?? '']),
  }
  const pool = pools[t.of].map((text) => text.trim()).filter((text) => text !== '')
  if (pool.length === 0) return `none-${randomUUID()}`
  const text = pool[t.pick % pool.length]!
  const cut = CUTS[t.cut]!(text, t.a, t.b).trim()
  return cut === '' ? text : cut
}

// ─── A store, its records and its surfaces ───────────────────────────────────────────────────────────────────────

class SearchedStore {
  readonly all: Records = { customers: [], orders: [] }
  private made = 0

  private constructor(
    private readonly k: Kernel,
    private readonly served: ServedKernel,
    private readonly admin: AdminSession,
  ) {}

  static async open(k: Kernel): Promise<SearchedStore> {
    const served = await serveKernel(k)
    return new SearchedStore(k, served, await adminSession(k, served.baseUrl))
  }

  stop = (): Promise<void> => this.served.stop()

  private through(surface: ToolSurface): Surface {
    const caller = { auth: { userId: this.admin.userId, roles: ['admin' as const] }, agent: AGENT }
    return async (tool, args) => {
      const result = await surface.call(tool, args, caller)
      const { structured } = contentOf(result)
      if (result.isError === true) throw new Error(`${tool}: ${JSON.stringify(structured)}`)
      return structured
    }
  }

  /** A connected agent, as `/api/mcp` serves it. */
  get mcp(): Surface {
    return this.through(toolSurface(this.k.app))
  }

  /** The admin's built-in assistant. */
  get assistant(): Surface {
    return this.through(this.k.app.assistantTools!)
  }

  /** The signed-in admin's own requests, read in a tool answer's shape: a list's `meta` beside its items. */
  get http(): Surface {
    return async (tool, args) => {
      const { path } = Object.values(SEARCHES).find((search) => search.tool === tool)!
      const res = await this.admin.send('GET', `${path}?${new URLSearchParams(args).toString()}`)
      if (res.status !== 200) throw new Error(`GET ${path}: ${JSON.stringify(res.body)}`)
      const { data, meta } = res.body
      return Array.isArray(data) ? { ...meta, items: data } : { ...meta, ...(data as Answer) }
    }
  }

  async writeCustomer(c: Omit<WrittenCustomer, 'id'>): Promise<WrittenCustomer> {
    const id = randomUUID()
    const now = new Date()
    await unaudited(() =>
      this.k.store.transaction((tx) =>
        this.k.repos.customer.insert(tx, {
          id,
          ...c,
          passwordHash: `$2a$04$stored-hash-${id}`,
          createdAt: now,
          updatedAt: now,
        }),
      ),
    )
    const written = { id, ...c }
    this.all.customers.push(written)
    return written
  }

  async writeOrder(o: Omit<WrittenOrder, 'id'>, postalCode?: string): Promise<WrittenOrder> {
    const [placed] = await insertOrders(this.k, [
      {
        status: 'confirmed',
        ...o,
        ...(postalCode !== undefined && { shippingAddress: { ...address, postalCode } }),
      },
    ])
    const written = { id: placed!.id, ...o }
    this.all.orders.push(written)
    return written
  }

  /** Writes a draft under a domain of its own, so no two runs share an address. */
  async write(draft: Draft): Promise<Records> {
    this.made += 1
    const run = this.made
    const emailOf = (e: { local: string; tail: string }) => `${e.local}@d${run}.${e.tail}`
    const written: Records = { customers: [], orders: [] }
    for (const c of draft.customers) {
      written.customers.push(await this.writeCustomer({ ...c, email: emailOf(c.email) }))
    }
    for (const [i, o] of draft.orders.entries()) {
      const email = emailOf(o.email)
      written.orders.push(
        await this.writeOrder({
          orderNumber: `${o.prefix}-${run}-${i}`,
          email: o.shouted ? email.toUpperCase() : email,
          customerId: o.customer === null ? null : `${o.customer}-${run}-${i}`,
        }),
      )
    }
    return written
  }
}

/** Every search on `ask` answers, for any stored records and any term, the records the reference admits. */
async function answersTheReference(
  store: SearchedStore,
  ask: Surface,
  how: Matching,
  numRuns: number,
  sources: readonly Source[] = ANY_SOURCE,
): Promise<void> {
  await fc.assert(
    fc.asyncProperty(runArb(sources), async ({ draft, terms }) => {
      const run = await store.write(draft)
      for (const term of terms.map((t) => termOf(t, run))) {
        for (const name of SEARCH_NAMES) {
          const expected = reference(store.all, how, name, term)
          const wanted = [...expected.orders, ...expected.customers]
          const found = await answered(ask, name, term)
          const label = `${name}: ${JSON.stringify(term)}`
          if (name === 'admin_search q') {
            // At most five of each kind, so what it answers is some of the records, as many as fit.
            const fits =
              Math.min(expected.orders.length, SEARCH_LIMIT) +
              Math.min(expected.customers.length, SEARCH_LIMIT)
            expect(
              found.filter((id) => !wanted.includes(id)),
              `${label}: answered, not matched`,
            ).toEqual([])
            expect(found.length, `${label}: records answered`).toBe(fits)
          } else {
            expect([...found].sort(), label).toEqual([...wanted].sort())
          }
          if (wanted.length === 0) {
            const { tool, key } = SEARCHES[name]
            expect(await ask(tool, { [key]: term }), `${label} and a term nothing holds`).toEqual(
              await ask(tool, { [key]: `none-${randomUUID()}` }),
            )
          }
        }
      }
    }),
    { numRuns },
  )
}

/** `wholeMatchOnly` of each search's answer to each term, sorted; undefined where the answer has none. */
async function narrowed(ask: Surface, names: readonly SearchName[], terms: readonly string[]) {
  const said: Array<{ search: string; term: string; wholeMatchOnly: unknown }> = []
  for (const search of names) {
    const { tool, key } = SEARCHES[search]
    for (const term of terms) {
      const { wholeMatchOnly } = await ask(tool, { [key]: term })
      said.push({
        search,
        term,
        wholeMatchOnly: Array.isArray(wholeMatchOnly)
          ? [...(wholeMatchOnly as string[])].sort()
          : wholeMatchOnly,
      })
    }
  }
  return said
}

const saying = (
  names: readonly SearchName[],
  terms: readonly string[],
  wholeMatchOnly: string[] | undefined,
) => names.flatMap((search) => terms.map((term) => ({ search, term, wholeMatchOnly })))

/**
 * What an agent that sees only who matched can spell: from `@`, a character at a time to the right and then to the
 * left, keeping each guess that `tells`. '' when no guess ever told.
 */
async function spelledFrom(
  tells: (guess: string) => Promise<boolean>,
  alphabet: readonly string[],
  longest: number,
): Promise<string> {
  let known = (await tells('@')) ? '@' : ''
  const grow = async (next: (guess: string, char: string) => string): Promise<boolean> => {
    for (const char of alphabet) {
      const guess = next(known === '' ? '@' : known, char)
      if (await tells(guess)) {
        known = guess
        return known.length < longest
      }
    }
    return false
  }
  while (await grow((guess, char) => guess + char));
  while (await grow((guess, char) => char + guess));
  return known
}

const withholding =
  (withhold: CustomerField[]) =>
  (config: NymbalConfig): NymbalConfig => ({
    ...config,
    agents: { ...config.agents, mcp: { ...config.agents.mcp, withhold } },
  })

const BY_CUSTOMER: SearchName[] = ['admin_customers_list q', 'admin_search q']

/** `open` answers a kernel on a database of its own, its config reshaped by `configure`. */
export function withheldSearchSuite(
  dialect: Kernel['dialect'],
  open: (configure?: (config: NymbalConfig) => NymbalConfig) => Promise<Kernel>,
): void {
  const numRuns = dialect === 'sqlite' ? 40 : 25

  /** A store for one describe, opened before its tests and stopped after them. */
  function storeOf(configure?: (config: NymbalConfig) => NymbalConfig): () => SearchedStore {
    let store: SearchedStore | undefined
    beforeAll(async () => {
      store = await SearchedStore.open(await open(configure))
    }, 60_000)
    afterAll(async () => {
      await store?.stop()
    })
    return () => store!
  }

  describe(`a connected agent on the default config (${dialect})`, () => {
    const store = storeOf()

    // Kills: a search that still answers who holds part of an address, on any one of the four.
    it('AC-1: growing a guess from @ a character at a time spells nothing of a stored address through any search, though the whole address, in any case and with spaces round it, finds its customer and its order', async () => {
      const email = 'ab@ba.ab'
      const customer = await store().writeCustomer({ email, firstName: 'Quill', lastName: 'Quist' })
      const order = await store().writeOrder({ orderNumber: 'Q-1', email, customerId: null })
      const target = [customer.id, order.id]
      const tells = (name: SearchName) => async (guess: string) =>
        (await answered(store().mcp, name, guess)).some((id) => target.includes(id))

      const spelled: Partial<Record<SearchName, string>> = {}
      const found: SearchName[] = []
      for (const name of SEARCH_NAMES) {
        spelled[name] = await spelledFrom(tells(name), ['a', 'b', '.'], email.length)
        if (await tells(name)('  AB@ba.ab ')) found.push(name)
      }

      expect(spelled).toEqual(Object.fromEntries(SEARCH_NAMES.map((name) => [name, ''])))
      expect(found).toEqual(SEARCH_NAMES)
    }, 60_000)

    it('AC-1: property: for any stored customers and orders and any term, each search answers a record for its email exactly when the term, in any case, is the whole address, and by part of a name, an order number or a customer id as before; a term that matches none answers what a term nothing holds answers', async () => {
      await answersTheReference(store(), store().mcp, { email: 'whole', name: 'part' }, numRuns)
    }, 120_000)

    it("AC-1: every search with a term says wholeMatchOnly: ['email'], whether it was a whole address, part of one, part of a name or number, or nothing the store holds", async () => {
      const email = `wren-${randomUUID()}@said.test`
      await store().writeCustomer({ email, firstName: 'Wrenna', lastName: 'Said' })
      await store().writeOrder({ orderNumber: 'WRENNA-1', email, customerId: 'wrenna-1' })
      const terms = [email, email.slice(email.indexOf('@')), 'wrenn', `none-${randomUUID()}`]

      const said = await narrowed(store().mcp, SEARCH_NAMES, terms)

      expect(said).toEqual(saying(SEARCH_NAMES, terms, ['email']))
    })
  })

  describe(`a connected agent that is not sent names either (${dialect})`, () => {
    const store = storeOf(withholding(['email', 'phone', 'address', 'postcode', 'name']))

    // Kills: names left to match by part once they are withheld; both names together not read as a whole name.
    it('AC-2: property: with name withheld beside email, a search answers a customer for a name exactly when the term is the whole first name, the whole last name or both with one space, in any case', async () => {
      const whole: Matching = { email: 'whole', name: 'whole' }
      await answersTheReference(store(), store().mcp, whole, numRuns, ['name'])
    }, 120_000)

    it('AC-2: with name withheld beside email, the searches that match a name say wholeMatchOnly names both', async () => {
      const terms = ['Ottoline', 'ottol', `none-${randomUUID()}`]
      await store().writeCustomer({
        email: `${randomUUID()}@said.test`,
        firstName: 'Ottoline',
        lastName: 'Said',
      })

      const said = await narrowed(store().mcp, BY_CUSTOMER, terms)

      expect(said).toEqual(saying(BY_CUSTOMER, terms, ['email', 'name']))
    })
  })

  describe(`a connected agent that is sent emails but not names (${dialect})`, () => {
    const store = storeOf(withholding(['name']))

    // Kills: both fields narrowed whenever either is withheld.
    it("AC-2: with only name withheld, an email still matches by part, a name only whole, and the searches that match a name say wholeMatchOnly: ['name']", async () => {
      const email = `ibis-${randomUUID()}@said.test`
      await store().writeCustomer({ email, firstName: 'Marisol', lastName: 'Brack' })
      const terms = [email, email.slice(0, 12), 'mariso']

      await answersTheReference(store(), store().mcp, { email: 'part', name: 'whole' }, numRuns)
      const said = await narrowed(store().mcp, BY_CUSTOMER, terms)

      expect(said).toEqual(saying(BY_CUSTOMER, terms, ['name']))
    }, 120_000)
  })

  // ─── Where nothing is withheld, search is as it was ────────────────────────────────────────────────────────────

  const BY_PART: Matching = { email: 'part', name: 'part' }

  /** Every search on `ask` matches by part, and no answer says it was narrowed. */
  async function searchesByPart(store: SearchedStore, ask: Surface): Promise<void> {
    const email = `heron-${randomUUID()}@part.test`
    const customer = await store.writeCustomer({ email, firstName: 'Hera', lastName: 'Part' })
    const order = await store.writeOrder({
      orderNumber: `H-${randomUUID()}`,
      email,
      customerId: null,
    })
    const part = email.slice(3, 20)

    const found = await Promise.all(SEARCH_NAMES.map((name) => answered(ask, name, part)))
    expect(found.map((ids) => ids.length)).toEqual([1, 2, 1, 1])
    expect(new Set(found.flat())).toEqual(new Set([customer.id, order.id]))
    await answersTheReference(store, ask, BY_PART, Math.ceil(numRuns / 2))
    expect(await narrowed(ask, SEARCH_NAMES, [email, part])).toEqual(
      saying(SEARCH_NAMES, [email, part], undefined),
    )
  }

  /** `postcode` answers the orders whose shipping postcode starts so, case and spaces ignored. */
  async function matchesThePostcodeStart(store: SearchedStore, ask: Surface): Promise<void> {
    const stored = ['ZZ1A 1AA', 'ZZ1V 3LP', 'ZZ2 6AN', 'E1 1ZZ']
    const orders: Array<{ id: string; postcode: string }> = []
    for (const postcode of stored) {
      const { id } = await store.writeOrder(
        { orderNumber: `Z-${randomUUID()}`, email: `${randomUUID()}@z.test`, customerId: null },
        postcode,
      )
      orders.push({ id, postcode: postcode.replaceAll(' ', '') })
    }
    const written = new Set(orders.map((o) => o.id))
    for (const start of ['zz', 'ZZ1', 'zz1 a1', 'ZZ1V3LP', '1ZZ']) {
      const answer = await ask('admin_orders_list', { postcode: start, limit: String(PAGE) })
      const squeezed = start.replaceAll(' ', '').toUpperCase()
      expect(
        idsIn(answer, 'items')
          .filter((id) => written.has(id))
          .sort(),
        `postcode ${start}`,
      ).toEqual(
        orders
          .filter((o) => o.postcode.startsWith(squeezed))
          .map((o) => o.id)
          .sort(),
      )
      // No email or name was searched, so nothing was narrowed.
      expect('wholeMatchOnly' in answer, `postcode ${start}: wholeMatchOnly`).toBe(false)
    }
  }

  describe(`the admin's own search and the assistant's, on the default config (${dialect})`, () => {
    const store = storeOf()

    it('AC-3: the signed-in admin over HTTP finds by part of an email, a name, a number or an id, with no wholeMatchOnly', async () => {
      await searchesByPart(store(), store().http)
    }, 120_000)

    it("AC-3: the admin's assistant finds by part of an email, a name, a number or an id, with no wholeMatchOnly", async () => {
      await searchesByPart(store(), store().assistant)
    }, 120_000)

    it('AC-3: admin_orders_list postcode matches the start of the shipping postcode over HTTP, for the assistant and for a connected agent that is not sent postcodes', async () => {
      await matchesThePostcodeStart(store(), store().http)
      await matchesThePostcodeStart(store(), store().assistant)
      await matchesThePostcodeStart(store(), store().mcp)
    }, 60_000)
  })

  describe(`a connected agent that is sent every field (${dialect})`, () => {
    const store = storeOf(withholding([]))

    it('AC-3: over MCP with withhold: [], every search finds by part, with no wholeMatchOnly, and postcode matches the start', async () => {
      await searchesByPart(store(), store().mcp)
      await matchesThePostcodeStart(store(), store().mcp)
    }, 120_000)
  })
}
