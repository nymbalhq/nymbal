import {
  agentSource,
  NotFoundError,
  type Cart,
  type CartSource,
  type HttpAdapter,
  type RequestContext,
  type ResponseCookie,
  type ResponseEnvelope,
  type ShopperCart,
} from '@nymbalhq/types'
import { isSellable, type CartService } from '../services/cart-service.js'
import type { AfterSignIn, SecureCookies } from './auth.js'
import type { ProductRepository } from '../repositories/product.js'
import type { VariantRepository } from '../repositories/variant.js'
import { cartCodes, cartTotals } from '../services/promotions-quote.js'
import { ok, fail, renderError } from './envelope.js'

const CART_COOKIE = 'nymbal.cart'

interface AddItemBody {
  variantId?: string
  qty?: number
}

interface UpdateBody {
  qty?: number
}

export const CODE_MAX_LENGTH = 64

/**
 * A trimmed code a cart takes: 1 to 64 characters, and not `.` or `..`, which a browser resolves out of the DELETE's
 * path, so a cart holding one could never be rid of it.
 */
export function isCartCode(code: string): boolean {
  return code.length > 0 && code.length <= CODE_MAX_LENGTH && code !== '.' && code !== '..'
}

/** A cart as the routes answer it: its lines, what it comes to, and what the engine said of each code. */
function pricedAt(cart: Cart, pricesIncludeTax: boolean): ShopperCart {
  return {
    ...cart,
    totals: cartTotals(cart, pricesIncludeTax),
    promotions: cartCodes(cart.promotions),
  }
}

function cookie(token: string, secure = false): ResponseCookie[] {
  return [
    {
      name: CART_COOKIE,
      value: token,
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      secure,
      maxAge: 60 * 60 * 24 * 30,
    },
  ]
}

/** Ends the browser's cart, as logout does and a sign-in does for a cart that is not the customer's to keep. */
export function expiredCartCookie(secure = false): ResponseCookie {
  return { name: CART_COOKIE, value: '', path: '/', maxAge: 0, httpOnly: true, secure }
}

/** The sign-in hook that folds the browser's guest cart into the customer's and points the cookie at the result. */
export function mergeCartOnSignIn(
  cart: CartService,
  secure: SecureCookies = () => false,
): AfterSignIn {
  return async (ctx, customerId) => {
    const guestToken = ctx.cookies[CART_COOKIE]
    const result = await cart.signIn(guestToken, customerId)
    if (result !== null) return cookie(result.token, secure())
    return guestToken === undefined ? [] : [expiredCartCookie(secure())]
  }
}

export interface RegisterCartRoutesDeps {
  cart: CartService
  productRepo: ProductRepository
  variantRepo: VariantRepository
  secureCookies?: SecureCookies
  /** The store's prices hold their tax; false when not given. */
  pricesIncludeTax?: boolean
  /** Whether this session of the customer is still signed in. Not given: no session is, so every bearer is a guest. */
  sessionLive?: (customerId: string, sessionId: string) => Promise<boolean>
}

/** The signed-in shopper a request is from: none for a guest, a lapsed bearer or an agent's call. */
export function shopperOf(ctx: RequestContext): string | undefined {
  return ctx.agent === undefined ? ctx.auth?.userId : undefined
}

/** Who a cart this request opens is for: only the tool invoker sets `ctx.agent`, so no header makes it an agent's. */
function sourceOf(ctx: RequestContext): CartSource {
  return ctx.agent === undefined ? 'storefront' : agentSource(ctx.agent.name)
}

export function registerCartRoutes(adapter: HttpAdapter, deps: RegisterCartRoutesDeps): void {
  const { cart, productRepo, variantRepo } = deps
  const priced = (c: Cart) => pricedAt(c, deps.pricesIncludeTax ?? false)

  /**
   * The cart a request acts on, and whom a cart made for it belongs to. The cookie's cart, as a guest's, unless a
   * signed-in shopper whose session is still live changes a store cart nobody owns or names no live cart: then their
   * account's, found as a sign-in finds it. A cart the shopper or another account owns, an agent's handed-off cart and
   * a read of a cart nobody owns are the cookie's, which the cookie alone opens anyway, so they read no session.
   */
  async function cartFor(
    ctx: RequestContext,
    change: boolean,
  ): Promise<{ token: string | undefined; owner: string | null }> {
    const named = ctx.cookies[CART_COOKIE]
    const asGuest = { token: named, owner: null }
    const shopper = shopperOf(ctx)
    if (shopper === undefined) return asGuest
    const stored = named ? await cart.get(named, { evaluate: false }) : null
    if (stored && (stored.customerId !== null || !change || stored.source !== 'storefront')) {
      return asGuest
    }
    const session = ctx.auth?.sessionId
    if (session === undefined || !(await deps.sessionLive?.(shopper, session))) return asGuest
    const own = await cart.signIn(named, shopper)
    return { token: own?.token, owner: shopper }
  }

  /** Sets the cookie to `token` on `env` when it is not the cart the cookie named. */
  function pointed(ctx: RequestContext, token: string, env: ResponseEnvelope): ResponseEnvelope {
    if (token !== ctx.cookies[CART_COOKIE]) env.cookies = cookie(token, deps.secureCookies?.())
    return env
  }

  /**
   * A change to the cart the request acts on; `cart.missing` when there is none, since only a read and an add make one.
   * A refusal points the cookie too: a join it followed has already happened.
   */
  async function changing(
    ctx: RequestContext,
    act: (token: string) => Promise<ResponseEnvelope>,
    refused: typeof renderError = renderError,
  ): Promise<ResponseEnvelope> {
    let token: string | undefined
    try {
      token = (await cartFor(ctx, true)).token
      if (!token) return fail('cart.missing', 'no active cart', 404)
      return pointed(ctx, token, await act(token))
    } catch (err) {
      const env = refused(err, ctx.logger)
      return token === undefined ? env : pointed(ctx, token, env)
    }
  }

  adapter.registerRoute('GET', '/api/cart', async (ctx) => {
    try {
      const { token, owner } = await cartFor(ctx, false)
      const existing = token ? await cart.get(token) : null
      if (existing) return pointed(ctx, existing.token, ok(priced(existing)))
      const fresh = await cart.getOrCreate(undefined, owner, sourceOf(ctx))
      const env = ok(priced(fresh))
      env.cookies = cookie(fresh.token, deps.secureCookies?.())
      return env as ResponseEnvelope
    } catch (err) {
      return renderError(err, ctx.logger)
    }
  })

  adapter.registerRoute('POST', '/api/cart/items', async (ctx) => {
    let token: string | undefined
    try {
      const body = ctx.body as AddItemBody | undefined
      if (!body?.variantId) return fail('cart.invalid', 'variantId required', 400)
      const qty = body.qty ?? 1
      const { variantId } = body
      const variant = await variantRepo.store.read((tx) => variantRepo.findById(tx, variantId))
      const product =
        variant &&
        (await productRepo.store.read((tx) => productRepo.findById(tx, variant.productId)))
      // What is not for sale answers as an unknown id does, so a draft's existence is not disclosed.
      if (!variant || !product || !isSellable(variant, product)) {
        return fail('cart.variant_missing', 'variant not found', 404)
      }
      if (variant.stock < qty) {
        return fail('cart.out_of_stock', 'insufficient stock', 409, {
          variantId: variant.id,
          available: variant.stock,
        })
      }
      const target = await cartFor(ctx, true)
      token = target.token ?? (await cart.getOrCreate(undefined, target.owner, sourceOf(ctx))).token
      const updated = await cart.addItem(token, {
        variantId: variant.id,
        productId: product.id,
        productSlug: product.slug,
        productName: product.name,
        variantName: variant.name,
        priceMinor: variant.priceMinor,
        qty,
        imageUrl: (product.media[0] as { url?: string } | undefined)?.url ?? '',
      })
      const env = ok(priced(updated))
      env.cookies = cookie(token, deps.secureCookies?.())
      return env as ResponseEnvelope
    } catch (err) {
      // A join before the refusal has already happened, so the cookie follows the cart acted on.
      const env = renderError(err, ctx.logger)
      return token === undefined ? env : pointed(ctx, token, env)
    }
  })

  adapter.registerRoute('PATCH', '/api/cart/items/:variantId', (ctx) =>
    changing(ctx, async (token) => {
      const variantId = ctx.params.variantId
      if (!variantId) return fail('cart.variant_required', 'variantId param required', 400)
      const qty = (ctx.body as UpdateBody | undefined)?.qty ?? 0
      const updated = await cart.updateItemQuantity(token, variantId, qty)
      return ok(priced(updated))
    }),
  )

  adapter.registerRoute('DELETE', '/api/cart/items/:variantId', (ctx) =>
    changing(ctx, async (token) => {
      const variantId = ctx.params.variantId
      if (!variantId) return fail('cart.variant_required', 'variantId param required', 400)
      const updated = await cart.removeItem(token, variantId)
      return ok(priced(updated))
    }),
  )

  adapter.registerRoute('DELETE', '/api/cart', (ctx) =>
    changing(ctx, async (token) => ok(priced(await cart.clear(token)))),
  )

  adapter.registerRoute('POST', '/api/cart/codes', (ctx) =>
    changing(
      ctx,
      async (token) => {
        const code = (ctx.body as { code: string }).code.trim()
        if (!isCartCode(code)) {
          return fail('cart.code_invalid', `a code is 1 to ${CODE_MAX_LENGTH} characters`, 400)
        }
        return ok(priced(await cart.addCode(token, code)))
      },
      codeError,
    ),
  )

  adapter.registerRoute('DELETE', '/api/cart/codes/:code', (ctx) =>
    changing(
      ctx,
      async (token) => {
        const code = ctx.params.code
        if (!code) return fail('cart.code_invalid', 'code param required', 400)
        return ok(priced(await cart.removeCode(token, code)))
      },
      codeError,
    ),
  )
}

/** A stale cookie, whose cart has gone, is `cart.missing` here as on the routes that check for one up front. */
function codeError(err: unknown, logger: Parameters<typeof renderError>[1]) {
  if (err instanceof NotFoundError) return fail('cart.missing', 'no active cart', 404)
  return renderError(err, logger)
}
