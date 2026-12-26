import { randomUUID } from 'node:crypto'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import fc from 'fast-check'
import { decodeJwt, SignJWT } from 'jose'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Cart, CartItem } from '@nymbalhq/types'
import {
  agentCaller,
  openContinueUrl,
  serveWithAgents,
  ucpCheckout,
  type AgentStore,
} from '../support/agents.js'
import { createKernel, seedVariant, type Kernel, type Seeded } from '../support/kernel.js'
import { adminAccount } from '../support/mcp.js'
import { uniqueCode } from '../support/promotions.js'
import { openRaw, type RawReader } from '../support/raw.js'
import { lapsedToken } from '../support/recently-viewed.js'
import { primedShopper } from '../support/security.js'
import type { CookieJar, ShopResponse } from '../support/shopper.js'

// Whose cart a cart request acts on, over HTTP on a SQLite store served as `nymbal dev` serves it: a signed-in
// shopper's is their account's, found as a sign-in finds it; a browser whose session has ended is a guest's; and a
// guest's, an agent's and an agent-made cart keep the owner they had.

const CART_COOKIE = 'nymbal.cart'
const PASSWORD = 'cart-owner-correct-horse'
const AGENT = 'acme-bot'
/** The most codes one cart holds: the next one is refused by the cart itself. */
const CODES_PER_CART = 5

type Pairs = Array<[string, number]>

interface CartRow {
  token: string
  customer_id: string | null
  source: string
  items: string
  updated_at: string
}

interface Customer {
  id: string
  email: string
}

/** One browser: its cookies, as a browser keeps them, and the bearer its page holds once it has signed in. */
interface Browser {
  jar: CookieJar
  /** Sends with this browser's cookies and `token` as the bearer; no token, no authorization header. */
  send<T = Cart>(
    method: string,
    path: string,
    body?: unknown,
    token?: string,
  ): Promise<ShopResponse<T>>
}

let store: AgentStore
let k: Kernel
let raw: RawReader
let X: Seeded
let Y: Seeded
let Z: Seeded

beforeAll(async () => {
  k = await createKernel({ dialect: 'sqlite' })
  store = await serveWithAgents(k)
  raw = openRaw(k.dialect, k.target)
  X = await seedVariant(k, 100_000)
  Y = await seedVariant(k, 100_000)
  Z = await seedVariant(k, 100_000)
}, 60_000)

afterAll(async () => {
  await raw?.close()
  await store?.stop()
})

/** A browser of its own; given a jar, one that starts with a copy of those cookies. */
async function browser(from: CookieJar = new Map()): Promise<Browser> {
  const shop = await primedShopper(store.baseUrl, new Map(from))
  return {
    jar: shop.jar,
    async send<T>(method: string, path: string, body?: unknown, token?: string) {
      const res = await shop.call<T>(method, path, body, {
        headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
      })
      for (const header of res.setCookies) {
        if (/;\s*max-age=0(;|$)/i.test(header)) shop.jar.delete(header.split('=')[0]!.trim())
      }
      return res
    },
  }
}

/** A browser with these cookies but no cart cookie. */
async function withoutCart(from: CookieJar): Promise<Browser> {
  const b = await browser(from)
  b.jar.delete(CART_COOKIE)
  return b
}

/** A customer with no session and no cart. */
async function newCustomer(): Promise<Customer> {
  const email = `owner-${randomUUID()}@cart.test`
  const { customer, tokens } = await k.services.auth.register({ email, password: PASSWORD })
  await k.services.auth.logout(tokens.refreshToken)
  return { id: customer.id, email }
}

/** Signs `customer` in from `b` over HTTP and answers the bearer. */
async function signIn(b: Browser, customer: Customer): Promise<string> {
  const res = await b.send<{ accessToken: string }>('POST', '/api/auth/login', {
    email: customer.email,
    password: PASSWORD,
  })
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return res.body.data!.accessToken
}

/** A cart in the store holding these lines, the customer's when given one. */
async function storedCart(owner: string | null, lines: Array<[Seeded, number]>): Promise<string> {
  const { token } = await k.services.cart.getOrCreate(undefined, owner)
  for (const [seeded, qty] of lines) {
    await k.services.cart.addItem(token, {
      variantId: seeded.variantId,
      productId: seeded.productId,
      productName: 'Transactional Widget',
      variantName: 'Default',
      priceMinor: seeded.priceMinor,
      imageUrl: '',
      qty,
    })
  }
  return token
}

/** The cart's whole row, as a second connection reads it; undefined when it is gone. */
async function rowOf(token: string): Promise<CartRow | undefined> {
  return (await raw.rows<CartRow>('SELECT * FROM carts WHERE token = ?', [token]))[0]
}

const cartsOf = (customerId: string): Promise<CartRow[]> =>
  raw.rows<CartRow>('SELECT * FROM carts WHERE customer_id = ?', [customerId])

const sorted = (pairs: Pairs): Pairs => [...pairs].sort(([a], [b]) => a.localeCompare(b))

const linesOf = (items: ReadonlyArray<Pick<CartItem, 'variantId' | 'qty'>>): Pairs =>
  sorted(items.map((i): [string, number] => [i.variantId, i.qty]))

const storedLines = (row: CartRow | undefined): Pairs =>
  linesOf(JSON.parse(row?.items ?? '[]') as CartItem[])

const lines = (...held: Array<[Seeded, number]>): Pairs =>
  sorted(held.map(([seeded, qty]): [string, number] => [seeded.variantId, qty]))

const itemPath = (seeded: Seeded): string =>
  `/api/cart/items/${encodeURIComponent(seeded.variantId)}`

const addBody = (seeded: Seeded, qty: number) => ({ variantId: seeded.variantId, qty })

/** The cart a 200 answers. */
function answered(res: ShopResponse<Cart>, label = ''): Cart {
  expect(res.status, `${label} ${JSON.stringify(res.body)}`).toBe(200)
  return res.body.data!
}

const refusalOf = (res: ShopResponse<unknown>): [number, string | undefined] => [
  res.status,
  res.body.error?.code,
]

describe('a signed-in shopper’s cart is their account’s', () => {
  type Op =
    | { op: 'read' | 'clear' | 'drop' | 'stale'; device: 0 | 1 }
    | { op: 'add' | 'set'; device: 0 | 1; variant: number; qty: number }
    | { op: 'remove'; device: 0 | 1; variant: number }

  const device = fc.constantFrom<0 | 1>(0, 1)
  const variant = fc.nat({ max: 2 })
  const arbOp: fc.Arbitrary<Op> = fc.oneof(
    { weight: 2, arbitrary: fc.record({ op: fc.constant('read' as const), device }) },
    {
      weight: 4,
      arbitrary: fc.record({
        op: fc.constant('add' as const),
        device,
        variant,
        qty: fc.integer({ min: 1, max: 5 }),
      }),
    },
    {
      weight: 2,
      arbitrary: fc.record({
        op: fc.constant('set' as const),
        device,
        variant,
        qty: fc.integer({ min: 0, max: 9 }),
      }),
    },
    { weight: 1, arbitrary: fc.record({ op: fc.constant('remove' as const), device, variant }) },
    { weight: 1, arbitrary: fc.record({ op: fc.constant('clear' as const), device }) },
    // The device's cart cookie runs out, or names a cart that is no longer there.
    { weight: 2, arbitrary: fc.record({ op: fc.constant('drop' as const), device }) },
    { weight: 1, arbitrary: fc.record({ op: fc.constant('stale' as const), device }) },
  )

  // Kills: a cart made with no owner, a second cart made beside the account's (per device, or once a cookie is lost),
  // a change that makes a cart, and an answer that leaves the device's cookie on another cart.
  it('AC-1: property: for a shopper signed in on two devices, each of which may lose its cart cookie or hold one of a cart that is gone, any sequence of reads, adds, quantity changes, removals and clears leaves them one cart, holding what the steps come to, and named by the answering device’s cookie', async () => {
    const pool = [X, Y, Z]
    await fc.assert(
      fc.asyncProperty(
        fc.boolean(),
        fc.array(arbOp, { minLength: 2, maxLength: 12 }),
        async (cartBeforeSignIn, ops) => {
          const shopper = await newCustomer()
          const devices = [await browser(), await browser()] as const
          /** The model: the account's one cart, null until something makes it. */
          let model: Map<string, number> | null = null
          if (cartBeforeSignIn) {
            answered(await devices[0].send('POST', '/api/cart/items', addBody(X, 1)))
            model = new Map([[X.variantId, 1]])
          }
          const bearers = [
            await signIn(devices[0], shopper),
            await signIn(devices[1], shopper),
          ] as const
          devices[0].jar.delete(CART_COOKIE)

          for (const [i, step] of ops.entries()) {
            const at = devices[step.device]
            const bearer = bearers[step.device]
            const label = `step ${i} ${JSON.stringify(step)}`
            if (step.op === 'drop') {
              at.jar.delete(CART_COOKIE)
              continue
            }
            if (step.op === 'stale') {
              at.jar.set(CART_COOKIE, `gone-${randomUUID()}`)
              continue
            }

            const existed = model !== null
            const held: Map<string, number> = model ?? new Map()
            const seeded = 'variant' in step ? pool[step.variant]! : X
            const id = seeded.variantId
            let res: ShopResponse<Cart>
            let refused = false
            if (step.op === 'read') {
              res = await at.send('GET', '/api/cart', undefined, bearer)
              model = held
            } else if (step.op === 'add') {
              res = await at.send('POST', '/api/cart/items', addBody(seeded, step.qty), bearer)
              held.set(id, (held.get(id) ?? 0) + step.qty)
              model = held
            } else if (step.op === 'set') {
              res = await at.send('PATCH', itemPath(seeded), { qty: step.qty }, bearer)
              refused = !held.has(id)
              if (!refused && step.qty === 0) held.delete(id)
              else if (!refused) held.set(id, step.qty)
            } else if (step.op === 'remove') {
              res = await at.send('DELETE', itemPath(seeded), undefined, bearer)
              refused = !existed
              held.delete(id)
            } else {
              res = await at.send('DELETE', '/api/cart', undefined, bearer)
              refused = !existed
              held.clear()
            }

            const owned = await cartsOf(shopper.id)
            expect(owned.length, `${label}: carts the account owns`).toBe(model === null ? 0 : 1)
            expect(storedLines(owned[0]), `${label}: the account's lines`).toEqual(
              sorted([...(model ?? [])]),
            )
            // A line that is not there, or no cart at all: only the second has a code of its own.
            const missing = refused && !existed
            expect(
              [res.status, missing ? res.body.error?.code : undefined],
              `${label}: ${JSON.stringify(res.body)}`,
            ).toEqual([refused ? 404 : 200, missing ? 'cart.missing' : undefined])
            if (refused) continue
            const cart = answered(res, label)
            expect(cart.token, `${label}: the cart answered`).toBe(owned[0]!.token)
            expect(linesOf(cart.items), `${label}: the lines answered`).toEqual(
              storedLines(owned[0]),
            )
            expect(at.jar.get(CART_COOKIE), `${label}: the device's cookie`).toBe(cart.token)
          }
        },
      ),
      { numRuns: 15 },
    )
  }, 120_000)

  // Kills: a cart made for a signed-in shopper with no owner, so the next person to sign in there takes it and the
  // shopper who filled it finds nothing.
  it('AC-2: A signs in with no cart cookie and adds X; B signs in carrying A’s cookie and gets none of it, A’s cart as it was; A, signing in from a browser with no cookies, reads X back', async () => {
    const a = await newCustomer()
    const b = await newCustomer()
    const shared = await browser()
    const bearerA = await signIn(shared, a)
    const added = answered(await shared.send('POST', '/api/cart/items', addBody(X, 2), bearerA))
    expect(shared.jar.get(CART_COOKIE)).toBe(added.token)
    const before = await rowOf(added.token)
    const next = await browser()
    next.jar.set(CART_COOKIE, added.token)

    const bearerB = await signIn(next, b)
    const cartB = answered(await next.send('GET', '/api/cart', undefined, bearerB))

    expect(linesOf(cartB.items), 'B’s cart').toEqual([])
    expect(await rowOf(added.token), 'A’s row').toEqual(before)
    const elsewhere = await browser()
    const again = await signIn(elsewhere, a)
    const cartA = answered(await elsewhere.send('GET', '/api/cart', undefined, again))
    expect([cartA.token, linesOf(cartA.items)], 'A’s cart').toEqual([
      added.token,
      linesOf(added.items),
    ])
  })
})

describe('a browser whose session has ended', () => {
  /** What a cart change other than an add answers a guest with no cart. */
  const CHANGES: ReadonlyArray<[string, () => string, unknown]> = [
    ['PATCH', () => itemPath(X), { qty: 3 }],
    ['DELETE', () => itemPath(X), undefined],
    ['DELETE', () => '/api/cart', undefined],
    ['POST', () => '/api/cart/codes', { code: 'ANY' }],
    ['DELETE', () => '/api/cart/codes/ANY', undefined],
  ]

  /** A's account cart holding X × 2, and A signed in on two devices. */
  async function signedInTwice() {
    const a = await newCustomer()
    const account = await storedCart(a.id, [[X, 2]])
    const first = await browser()
    const second = await browser()
    const T = await signIn(first, a)
    const T2 = await signIn(second, a)
    return { a, account, first, second, T, T2 }
  }

  /**
   * Every cart request of a tab that still sends `token`, once its session is over: each is answered as a guest's, and
   * A's cart is as it was before the first of them.
   */
  async function expectGuest(token: string, cookies: CookieJar, account: string): Promise<void> {
    const before = await rowOf(account)

    const reader = await withoutCart(cookies)
    const read = answered(await reader.send('GET', '/api/cart', undefined, token), 'read')
    expect([read.token === account, linesOf(read.items), read.customerId]).toEqual([
      false,
      [],
      null,
    ])
    expect(reader.jar.get(CART_COOKIE), 'the cookie the read left').toBe(read.token)
    expect((await rowOf(read.token))?.customer_id, 'the owner of the cart read').toBeNull()

    const adder = await withoutCart(cookies)
    const added = answered(await adder.send('POST', '/api/cart/items', addBody(Y, 1), token), 'add')
    expect(linesOf(added.items)).toEqual(lines([Y, 1]))
    expect(adder.jar.get(CART_COOKIE), 'the cookie the add left').toBe(added.token)
    expect((await rowOf(added.token))?.customer_id, 'the owner of the cart added to').toBeNull()

    const changer = await withoutCart(cookies)
    for (const [method, path, body] of CHANGES) {
      const res = await changer.send(method, path(), body, token)
      expect(refusalOf(res), `${method} ${path()}`).toEqual([404, 'cart.missing'])
    }

    const guest = await withoutCart(cookies)
    const ownerless = await storedCart(null, [[Z, 2]])
    guest.jar.set(CART_COOKIE, ownerless)
    const changed = answered(await guest.send('PATCH', itemPath(Z), { qty: 5 }, token), 'change')
    expect([changed.token, linesOf(changed.items)]).toEqual([ownerless, lines([Z, 5])])
    expect(await rowOf(ownerless)).toMatchObject({ customer_id: null })
    expect(guest.jar.get(CART_COOKIE), 'the cookie the change left').toBe(ownerless)

    expect(storedLines(await rowOf(account)), 'A’s lines').toEqual(lines([X, 2]))
    expect(await rowOf(account), 'A’s row').toEqual(before)
  }

  /** The same requests with a bearer whose session is live: each acts on A's cart. */
  async function expectAccount(token: string, cookies: CookieJar, account: string): Promise<void> {
    const reader = await withoutCart(cookies)
    const read = answered(await reader.send('GET', '/api/cart', undefined, token), 'live read')
    expect([read.token, linesOf(read.items)], 'read with the live session').toEqual([
      account,
      lines([X, 2]),
    ])
    expect(reader.jar.get(CART_COOKIE)).toBe(account)

    const adder = await withoutCart(cookies)
    const added = answered(
      await adder.send('POST', '/api/cart/items', addBody(Y, 1), token),
      'live add',
    )
    expect([added.token, linesOf(added.items)]).toEqual([account, lines([X, 2], [Y, 1])])

    const changer = await withoutCart(cookies)
    const changed = answered(
      await changer.send('PATCH', itemPath(X), { qty: 3 }, token),
      'live change',
    )
    expect([changed.token, linesOf(changed.items)]).toEqual([account, lines([X, 3], [Y, 1])])

    const guest = await withoutCart(cookies)
    const ownerless = await storedCart(null, [[Z, 2]])
    guest.jar.set(CART_COOKIE, ownerless)
    const joined = answered(
      await guest.send('PATCH', itemPath(Z), { qty: 5 }, token),
      'live change of an ownerless cart',
    )
    expect([joined.token, linesOf(joined.items)]).toEqual([account, lines([X, 3], [Y, 1], [Z, 5])])
    expect(guest.jar.get(CART_COOKIE)).toBe(account)
    expect((await cartsOf((await rowOf(account))!.customer_id!)).length).toBe(1)
  }

  /** The token still verifies: what ended is the session, not the token's fifteen minutes. */
  async function expectVerifies(token: string, customerId: string): Promise<void> {
    expect((await k.services.auth.verifyAccessToken(token)).sub).toBe(customerId)
  }

  const ENDINGS = [
    {
      how: 'signing out',
      end: (first: Browser) => first.send('POST', '/api/auth/logout'),
    },
    {
      how: 'ending that session in the devices list',
      end: (first: Browser, T: string) =>
        first.send(
          'DELETE',
          `/api/customers/me/sessions/${String(decodeJwt(T)['sid'])}`,
          undefined,
          T,
        ),
    },
  ]

  // Kills: any bearer that verifies opening the account's cart, so the browser that signed out shows it again; and a
  // session check made per customer, or against every token, so A's other device loses the cart.
  for (const { how, end } of ENDINGS) {
    it(`AC-3: after ${how}, a tab that still sends that session’s bearer is a guest: an empty ownerless cart of its own, and A’s cart neither read nor changed; A’s other device still acts on A’s cart`, async () => {
      const { a, account, first, second, T, T2 } = await signedInTwice()

      expect((await end(first, T)).status).toBe(200)

      await expectVerifies(T, a.id)
      await expectGuest(T, first.jar, account)
      await expectAccount(T2, second.jar, account)
    })
  }

  // Kills: a sign-out everywhere that leaves another device's open tab with the account's cart.
  it('AC-3: after signing out everywhere, a tab of either device that still sends its bearer is a guest: an empty ownerless cart of its own, and A’s cart neither read nor changed', async () => {
    const { a, account, first, second, T, T2 } = await signedInTwice()

    const ended = await first.send('DELETE', '/api/customers/me/sessions', undefined, T)
    expect(ended.status, JSON.stringify(ended.body)).toBe(200)

    for (const [token, device] of [
      [T, first],
      [T2, second],
    ] as const) {
      await expectVerifies(token, a.id)
      await expectGuest(token, device.jar, account)
    }
  })

  // Kills: a bearer with no session id read as a live session.
  it('AC-3: a bearer that verifies and names no session is a guest’s, though the customer is signed in elsewhere', async () => {
    const { a, account, second } = await signedInTwice()
    const now = Math.floor(Date.now() / 1000)
    const unnamed = await new SignJWT({
      sub: a.id,
      email: a.email,
      roles: ['customer'],
      type: 'access',
    })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt(now)
      .setIssuer('nymbal')
      .setExpirationTime(now + 15 * 60)
      .sign(new TextEncoder().encode(k.config.security.auth.jwtSecret))

    await expectVerifies(unnamed, a.id)
    await expectGuest(unnamed, second.jar, account)
    expect((await cartsOf(a.id)).map((c) => c.token)).toEqual([account])
  })
})

describe('a cart with no owner, and an agent’s', () => {
  /** What the agent reads of its checkout: its lines, or the refusal. */
  async function agentReads(id: string): Promise<unknown> {
    const result = await store.ucp.call('get_checkout', { id }, agentCaller(AGENT))
    const payload = (result.structuredContent ?? {}) as {
      line_items?: Array<{ item: { id: string }; quantity: number }>
    }
    return payload.line_items === undefined
      ? payload
      : sorted(payload.line_items.map((l): [string, number] => [l.item.id, l.quantity]))
  }

  // Kills: a read or a change that claims the agent's cart or joins it with the shopper's, so the cart is removed or
  // given an owner and the agent's checkout answers not found for good.
  it('AC-4: a signed-in shopper with a cart of their own opens an agent’s checkout link: a read shows the agent’s lines alone and writes nothing; a quantity change and an add change that cart, which keeps no owner and its source; the shopper’s own cart is untouched, and the agent reads the changed lines', async () => {
    const shopper = await newCustomer()
    const own = await storedCart(shopper.id, [[Z, 4]])
    const b = await browser()
    const bearer = await signIn(b, shopper)
    const checkout = await ucpCheckout(store, agentCaller(AGENT), [X.variantId])
    expect((await openContinueUrl(checkout.continueUrl, b.jar)).status).toBe(303)
    expect(b.jar.get(CART_COOKIE)).toBe(checkout.token)
    const ownBefore = await rowOf(own)
    const handed = await rowOf(checkout.token)
    expect(handed).toMatchObject({ customer_id: null, source: `agent:${AGENT}` })

    const read = answered(await b.send('GET', '/api/cart', undefined, bearer))

    expect([read.token, linesOf(read.items)]).toEqual([checkout.token, lines([X, 1])])
    expect(await rowOf(checkout.token), 'the row after a read').toEqual(handed)

    const changed = answered(await b.send('PATCH', itemPath(X), { qty: 3 }, bearer))
    const added = answered(await b.send('POST', '/api/cart/items', addBody(Y, 2), bearer))

    expect([changed.token, linesOf(changed.items)]).toEqual([checkout.token, lines([X, 3])])
    expect([added.token, linesOf(added.items)]).toEqual([checkout.token, lines([X, 3], [Y, 2])])
    const after = await rowOf(checkout.token)
    expect([after?.customer_id, after?.source]).toEqual([null, handed!.source])
    expect(storedLines(after)).toEqual(linesOf(added.items))
    expect(await rowOf(own), 'the shopper’s own cart').toEqual(ownBefore)
    expect(b.jar.get(CART_COOKIE), 'the cookie').toBe(checkout.token)
    expect(await agentReads(checkout.token), 'get_checkout').toEqual(linesOf(added.items))
  })

  // Kills: a read that claims or joins, so opening a page moves a cart's owner and restarts its idle period.
  it('AC-4: a signed-in shopper’s read of a store cart with no owner shows its lines alone and writes nothing, to it or to their own cart', async () => {
    const shopper = await newCustomer()
    const own = await storedCart(shopper.id, [[Z, 4]])
    const b = await browser()
    const bearer = await signIn(b, shopper)
    const ownerless = await storedCart(null, [[X, 1]])
    b.jar.set(CART_COOKIE, ownerless)
    const before = [await rowOf(ownerless), await rowOf(own)]

    const read = answered(await b.send('GET', '/api/cart', undefined, bearer))

    expect([read.token, linesOf(read.items)]).toEqual([ownerless, lines([X, 1])])
    expect([await rowOf(ownerless), await rowOf(own)]).toEqual(before)
    expect(b.jar.get(CART_COOKIE), 'the cookie').toBe(ownerless)
  })

  // Kills: a caller's sign-in read as a shopper's on the cart tools, so an agent's carts are taken into its caller's
  // account and joined into one.
  it('AC-7: over /api/mcp with a customer’s bearer and with an admin’s, two cart_addItem calls with no handle open two carts with no owner and an agent source, and a call with a handle changes that cart and not its owner', async () => {
    const customer = await newCustomer()
    const customerBearer = await signIn(await browser(), customer)
    const own = await storedCart(customer.id, [[Z, 4]])
    const admin = await adminAccount(k, store.baseUrl)

    for (const [who, token] of [
      ['a customer', customerBearer],
      ['an admin', admin.token],
    ] as const) {
      const client = new Client(
        { name: AGENT, version: '1.0.0' },
        { versionNegotiation: { mode: 'auto' } },
      )
      await client.connect(
        new StreamableHTTPClientTransport(new URL('/api/mcp', store.baseUrl), {
          requestInit: { headers: { authorization: `Bearer ${token}` } },
        }),
      )
      const add = async (seeded: Seeded, cart?: string): Promise<string | undefined> => {
        const result = await client.callTool({
          name: 'cart_addItem',
          arguments: { ...addBody(seeded, 1), ...(cart !== undefined && { cart }) },
        })
        expect(result.isError ?? false, `${who}: ${JSON.stringify(result.content)}`).toBe(false)
        return (result.structuredContent as { cartHandle?: string }).cartHandle
      }
      try {
        const opened = [(await add(X))!, (await add(X))!]

        expect(new Set(opened).size, `${who}: carts opened`).toBe(opened.length)
        for (const token of opened) {
          const row = await rowOf(token)
          expect([row?.customer_id, row?.source, storedLines(row)], who).toEqual([
            null,
            `agent:${AGENT}`,
            lines([X, 1]),
          ])
        }

        await add(Y, opened[0])
        const [named, other] = [await rowOf(opened[0]!), await rowOf(opened[1]!)]
        expect([named?.customer_id, storedLines(named)], `${who}: the cart named`).toEqual([
          null,
          lines([X, 1], [Y, 1]),
        ])
        expect(storedLines(other), `${who}: the cart not named`).toEqual(lines([X, 1]))

        const ownBefore = storedLines(await rowOf(own))
        await add(Z, own)
        const ownAfter = await rowOf(own)
        expect(ownAfter?.customer_id, `${who}: the owner of an owned cart`).toBe(customer.id)
        expect(storedLines(ownAfter)).toEqual(ownBefore.map(([id, qty]) => [id, qty + 1]))
      } finally {
        await client.close()
      }
    }
    expect((await cartsOf(customer.id)).map((c) => c.token)).toEqual([own])
    expect(await cartsOf(admin.userId)).toEqual([])
  }, 30_000)
})

describe('a change that is refused once the carts are joined', () => {
  /**
   * A shopper signed in with a cart of their own (Z × 2) whose browser's cookie names an ownerless store cart (X × 3),
   * each holding `codes` codes.
   */
  async function twoCarts(codes: number) {
    const shopper = await newCustomer()
    const own = await storedCart(shopper.id, [[Z, 2]])
    const b = await browser()
    const bearer = await signIn(b, shopper)
    const ownerless = await storedCart(null, [[X, 3]])
    for (const token of [own, ownerless]) {
      for (let i = 0; i < codes; i += 1) await k.services.cart.addCode(token, uniqueCode('KEPT'))
    }
    b.jar.set(CART_COOKIE, ownerless)
    return { b, bearer, own, ownerless }
  }

  /** What the browser's next read shows with no bearer, as a server-rendered page reads it. */
  async function expectJoined(b: Browser, own: string): Promise<void> {
    const next = answered(await b.send('GET', '/api/cart'))
    expect(linesOf(next.items), 'the next read with no bearer').toEqual(lines([X, 3], [Z, 2]))
    expect(next.token).toBe(own)
  }

  // Kills: a refusal that carries no cookie, so the browser is left naming the cart the join removed and the
  // server-rendered cart is empty.
  it('AC-5: a quantity change to a variant on neither cart is refused, and the browser’s next read with no bearer shows the joined lines', async () => {
    const { b, bearer, own } = await twoCarts(0)

    const refused = await b.send('PATCH', itemPath(Y), { qty: 2 }, bearer)

    expect(refused.status, JSON.stringify(refused.body)).toBe(404)
    await expectJoined(b, own)
  })

  it('AC-5: a code over the most a cart holds is refused, and the browser’s next read with no bearer shows the joined lines', async () => {
    const { b, bearer, own } = await twoCarts(CODES_PER_CART)

    const refused = await b.send('POST', '/api/cart/codes', { code: uniqueCode('OVER') }, bearer)

    expect(refused.body.error?.code, JSON.stringify(refused.body)).toBe('cart.code_limit')
    await expectJoined(b, own)
  })

  it('AC-5: an add that takes a joined line past the most a line holds is refused, and the browser’s next read with no bearer shows the joined lines', async () => {
    const shopper = await newCustomer()
    const own = await storedCart(shopper.id, [[X, 60]])
    const b = await browser()
    const bearer = await signIn(b, shopper)
    b.jar.set(CART_COOKIE, await storedCart(null, [[X, 50]]))

    const refused = await b.send('POST', '/api/cart/items', addBody(X, 1), bearer)

    expect(refusalOf(refused), JSON.stringify(refused.body)).toEqual([400, 'cart.qty_limit'])
    const next = answered(await b.send('GET', '/api/cart'))
    expect(linesOf(next.items), 'the next read with no bearer').toEqual(lines([X, 99]))
    expect(next.token).toBe(own)
  })
})

describe('a request with no bearer, or one that has lapsed', () => {
  // Kills: a fix that refuses, empties or joins the cart of a request that proves no sign-in: the server-rendered cart
  // pages and the WordPress kit send the cookie alone.
  it.each(['none', 'expired', 'foreign'] as const)(
    'AC-6: with a bearer that is %s, reads and changes on an ownerless and on an owned cart answer the cookie’s cart and leave its owner as it was, and a new cart has none',
    async (how) => {
      const customer = await newCustomer()
      const own = await storedCart(customer.id, [[X, 2]])
      const ownerless = await storedCart(null, [[X, 2]])
      const token = how === 'none' ? undefined : await lapsedToken(k, customer, how)

      for (const cart of [ownerless, own]) {
        const other = cart === own ? ownerless : own
        const [before, otherBefore] = [await rowOf(cart), await rowOf(other)]
        const b = await browser()
        b.jar.set(CART_COOKIE, cart)
        const label = cart === own ? 'an owned cart' : 'an ownerless cart'
        const steps: Array<[() => Promise<ShopResponse<Cart>>, Pairs]> = [
          [() => b.send('GET', '/api/cart', undefined, token), lines([X, 2])],
          [() => b.send('POST', '/api/cart/items', addBody(Y, 1), token), lines([X, 2], [Y, 1])],
          [() => b.send('PATCH', itemPath(X), { qty: 5 }, token), lines([X, 5], [Y, 1])],
          [() => b.send('DELETE', itemPath(Y), undefined, token), lines([X, 5])],
          [() => b.send('DELETE', '/api/cart', undefined, token), []],
        ]
        for (const [i, [send, want]] of steps.entries()) {
          const got = answered(await send(), label)
          expect([got.token, linesOf(got.items)], `${label}, step ${i}`).toEqual([cart, want])
          expect((await rowOf(cart))?.customer_id, `${label}, step ${i}: its owner`).toBe(
            before!.customer_id,
          )
        }
        expect(b.jar.get(CART_COOKIE), label).toBe(cart)
        expect(await rowOf(other), `${label}: the other cart`).toEqual(otherBefore)
      }

      const [reader, adder] = [await browser(), await browser()]
      const made = [
        answered(await reader.send('GET', '/api/cart', undefined, token)),
        answered(await adder.send('POST', '/api/cart/items', addBody(Y, 1), token)),
      ]
      expect(await Promise.all(made.map(async (c) => (await rowOf(c.token))?.customer_id))).toEqual(
        made.map(() => null),
      )
    },
  )
})
