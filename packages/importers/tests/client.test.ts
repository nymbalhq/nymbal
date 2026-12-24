import fc from 'fast-check'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { startWooCommerceServer } from '../../../tests/support/woocommerce-server.js'
import { WooCommerceClient, WooCommerceApiError } from '../src/woocommerce/client.js'

function makeCreds() {
  return { url: 'https://mystore.example.com', consumerKey: 'ck_abc', consumerSecret: 'cs_xyz' }
}

function jsonResponse(data: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

describe('WooCommerceClient', () => {
  let originalFetch: typeof fetch

  beforeEach(() => {
    originalFetch = globalThis.fetch
  })

  afterEach(() => {
    vi.stubGlobal('fetch', originalFetch)
  })

  it('sends correct Basic auth header', async () => {
    const calls: string[] = []
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      calls.push(
        String((init?.headers as Record<string, string> | undefined)?.['Authorization'] ?? ''),
      )
      return jsonResponse({})
    })

    const client = new WooCommerceClient(makeCreds())
    await client.healthCheck()

    const expected = `Basic ${Buffer.from('ck_abc:cs_xyz').toString('base64')}`
    expect(calls[0]).toBe(expected)
  })

  it('throws WooCommerceApiError on 401', async () => {
    vi.stubGlobal('fetch', async () => new Response('Unauthorized', { status: 401 }))
    const client = new WooCommerceClient(makeCreds())
    await expect(client.healthCheck()).rejects.toThrow(WooCommerceApiError)
  })

  it('paginates through all pages', async () => {
    let callCount = 0
    vi.stubGlobal('fetch', async (url: string) => {
      const page = new URL(url).searchParams.get('page')
      callCount++
      if (page === '1') {
        return jsonResponse([{ id: 1 }, { id: 2 }], 200, {
          'X-WP-Total': '3',
          'X-WP-TotalPages': '2',
        })
      }
      return jsonResponse([{ id: 3 }], 200, {
        'X-WP-Total': '3',
        'X-WP-TotalPages': '2',
      })
    })

    const client = new WooCommerceClient(makeCreds())
    const results: unknown[] = []
    for await (const page of client.paginate('/products')) {
      results.push(...page.items)
    }

    expect(results).toHaveLength(3)
    expect(callCount).toBe(2)
  })

  it('includes per_page=100 and orderby=id in requests', async () => {
    const urls: string[] = []
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(url)
      return jsonResponse([], 200, { 'X-WP-Total': '0', 'X-WP-TotalPages': '1' })
    })

    const client = new WooCommerceClient(makeCreds())
    for await (const _ of client.paginate('/products')) {
      /* consume */
    }

    const url = new URL(urls[0]!)
    expect(url.searchParams.get('per_page')).toBe('100')
    expect(url.searchParams.get('orderby')).toBe('id')
    expect(url.searchParams.get('order')).toBe('asc')
  })

  it('retries on 429 with Retry-After', async () => {
    let attempts = 0
    vi.stubGlobal('fetch', async () => {
      attempts++
      if (attempts < 2) {
        return new Response('Too Many Requests', {
          status: 429,
          headers: { 'Retry-After': '0' },
        })
      }
      return jsonResponse({})
    })

    const client = new WooCommerceClient(makeCreds())
    await client.healthCheck()
    expect(attempts).toBe(2)
  })

  it('getTotal reads X-WP-Total header', async () => {
    vi.stubGlobal('fetch', async () =>
      jsonResponse([], 200, { 'X-WP-Total': '42', 'X-WP-TotalPages': '1' }),
    )

    const client = new WooCommerceClient(makeCreds())
    const total = await client.getTotal('/products')
    expect(total).toBe(42)
  })

  it('never requests the address a list, a total or a settings group is redirected to, and fails naming it', async () => {
    const other = await startWooCommerceServer()
    const target = `${other.url}/wp-json/wc/v3/products`
    const source = await startWooCommerceServer({
      redirects: {
        '/products/categories': target,
        '/coupons': target,
        '/settings/general': target,
      },
    })
    try {
      const client = new WooCommerceClient({ ...makeCreds(), url: source.url })
      const read = async () => {
        const items: unknown[] = []
        for await (const page of client.paginate('/products/categories')) items.push(...page.items)
        return items
      }
      const outcomes = []
      for (const ask of [
        read,
        () => client.getTotal('/coupons'),
        () => client.getStoreSettings(),
      ]) {
        outcomes.push(
          await ask().then(
            () => 'answered',
            (e: Error) => e.message.includes(target),
          ),
        )
      }
      expect({ outcomes, requested: other.requests.map((r) => r.path) }).toEqual({
        outcomes: [true, true, true],
        requested: [],
      })
    } finally {
      await Promise.all([source.close(), other.close()])
    }
  })

  it('property: a store that moved to https, to or from www, or into a folder is refused with the --url to use instead, whatever the redirect status', async () => {
    const host = fc.constantFrom('shop.example', 'www.shop.example', 'shop.example:8443')
    const folder = fc.constantFrom('', '/shop', '/en/store')
    await fc.assert(
      fc.asyncProperty(
        host,
        folder,
        fc.constantFrom(301, 302, 303, 307, 308),
        async (to, path, status) => {
          const final = `https://${to}${path}`
          const answer = `${final}/wp-json/wc/v3/system_status`
          vi.stubGlobal(
            'fetch',
            async () =>
              new Response(null, { status, headers: { location: `${answer}?token=private` } }),
          )
          const client = new WooCommerceClient({ ...makeCreds(), url: 'http://shop.example/' })
          const message = await client.healthCheck().then(
            () => 'connected',
            (e: Error) => e.message,
          )
          expect(message).toBe(
            `http://shop.example redirects to ${answer}, and the import does not follow redirects. Run it again with the store's final address: --url ${final}`,
          )
        },
      ),
      { numRuns: 60 },
    )
  })

  it('follows up to 3 redirects within the store, sending the key on each, and refuses a 4th', async () => {
    const store = 'https://mystore.example.com'
    const hops: Record<string, string> = {
      [`${store}/wp-json/wc/v3/system_status`]: '/wp-json/wc/v3/system_status/',
      [`${store}/wp-json/wc/v3/system_status/`]: '/?rest_route=/wc/v3/system_status',
      [`${store}/?rest_route=/wc/v3/system_status`]: `${store}/en/wp-json/wc/v3/system_status`,
    }
    const seen: Array<[string, string, RequestRedirect | undefined]> = []
    let loop = false
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      seen.push([
        url,
        String((init?.headers as Record<string, string>)['Authorization']),
        init?.redirect,
      ])
      const location = loop ? `/loop/${seen.length}` : hops[url]
      return location === undefined
        ? jsonResponse({})
        : new Response(null, { status: 301, headers: { location } })
    })
    const { consumerKey, consumerSecret } = makeCreds()
    const auth = `Basic ${Buffer.from(`${consumerKey}:${consumerSecret}`).toString('base64')}`
    const outcome = await new WooCommerceClient(makeCreds()).healthCheck().then(
      () => 'connected',
      (e: Error) => e.message,
    )
    expect({ outcome, seen }).toEqual({
      outcome: 'connected',
      seen: [...Object.keys(hops), `${store}/en/wp-json/wc/v3/system_status`].map((url) => [
        url,
        auth,
        'manual',
      ]),
    })

    seen.length = 0
    loop = true
    const refused = await new WooCommerceClient(makeCreds()).healthCheck().then(
      () => 'connected',
      (e: Error) => e.message,
    )
    expect({ refused, requests: seen.length }).toEqual({
      refused: `${store} redirects more than 3 times within itself, last to ${store}/loop/4. Set --url to the store's final address, the one a browser ends on, and check that nothing on the store redirects /wp-json/`,
      requests: 4,
    })
  })

  it('suggests no address when the redirect leads to another store away from the API', async () => {
    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: 'https://shop.example/my-account/' },
        }),
    )
    const message = await new WooCommerceClient(makeCreds()).healthCheck().then(
      () => 'connected',
      (e: Error) => e.message,
    )
    expect(message).toBe(
      "https://mystore.example.com redirects to https://shop.example/my-account/, and the import does not follow redirects. Set --url to the store's final address, the one a browser ends on, and check that nothing on the store redirects /wp-json/",
    )
  })

  it('property: whatever address a store redirects to, the message holds only printable ASCII and suggests a --url only for an ordinary http(s) host name and path', async () => {
    /** Every character a header value may carry: Latin-1 bar NUL, CR and LF. */
    const byte = fc
      .integer({ min: 1, max: 0xff })
      .filter((c) => c !== 10 && c !== 13)
      .map((c) => String.fromCharCode(c))
    const junk = fc.string({ unit: byte, maxLength: 12 })
    const location = fc
      .tuple(
        fc.constantFrom('https://', 'http://', 'foo://', '//', '', 'javascript:'),
        fc.oneof(
          fc.constantFrom('shop.example', '169.254.169.254', '[::1]', '2130706433', 'x'),
          junk,
        ),
        fc.oneof(fc.constant(''), junk, fc.constant(';touch$IFS/tmp/x;$(id)|sh&')),
        fc.constantFrom('', '/wp-json/wc/v3/system_status', '/shop/wp-json/wc/v3'),
      )
      .map((parts) => parts.join(''))
    await fc.assert(
      fc.asyncProperty(location, async (to) => {
        vi.stubGlobal(
          'fetch',
          async () => new Response(null, { status: 302, headers: { location: to } }),
        )
        const message = await new WooCommerceClient(makeCreds()).healthCheck().then(
          () => 'connected',
          (e: Error) => e.message,
        )
        const suggested = /--url (\S+)$/.exec(message)?.[1]
        expect({
          printable: /^[\x20-\x7e]+$/.test(message),
          suggested:
            suggested === undefined ||
            (/^https?:\/\/[a-z0-9-]+(\.[a-z0-9-]+)*(:\d+)?[\w.~%/-]*$/.test(suggested) &&
              !/^https?:\/\/[\d.]+(?:[:/]|$)/.test(suggested)),
        }).toEqual({ printable: true, suggested: true })
      }),
      { numRuns: 300 },
    )
    const messages = []
    for (const to of [
      'https://shop.example/;touch$IFS/tmp/x;$(id)|sh&/wp-json/wc/v3/system_status',
      'http://169.254.169.254/wp-json/wc/v3',
      'foo://x/wp-json/wc/v3',
      'https://exa mple.com/wp-json/wc/v3',
    ]) {
      vi.stubGlobal(
        'fetch',
        async () => new Response(null, { status: 302, headers: { location: to } }),
      )
      messages.push(
        await new WooCommerceClient(makeCreds())
          .healthCheck()
          .catch((e: Error) => e.message.slice(e.message.indexOf(' and the import'))),
      )
    }
    expect(messages).toEqual(
      new Array(4).fill(
        " and the import does not follow redirects. Set --url to the store's final address, the one a browser ends on, and check that nothing on the store redirects /wp-json/",
      ),
    )
    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(null, { status: 302, headers: { location: 'https://exa mple.com/\x85' } }),
    )
    expect(
      await new WooCommerceClient(makeCreds()).healthCheck().catch((e: Error) => e.message),
    ).toMatch(/^https:\/\/mystore\.example\.com redirects to an address that cannot be read, /)
  })
})
