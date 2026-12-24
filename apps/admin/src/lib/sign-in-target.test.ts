import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { signInPath, signedInTarget } from './sign-in-target'

const ORIGIN = 'https://shop.test'

/** What the login page reads from a sign-in link. */
const fromLink = (link: string) => new URL(link, ORIGIN).searchParams.get('redirect')

/** Where the browser is sent: the router puts the target under /admin; `bare` is the target taken as a link itself. */
const landing = (target: string) => ({
  inAdmin: new URL(`/admin${target}`, ORIGIN),
  bare: new URL(target, ORIGIN),
})

describe('the page a sign-in goes on to', () => {
  // Kills: a check of the raw value alone, one that reads only the first character, or none.
  it('is the dashboard for a crafted link: another site, a script, a backslash, a control character, a dot segment, the sign-in page itself, and the encoded forms of these', () => {
    const crafted = [
      'https://evil.example/x',
      'https:evil.example',
      '//evil.example',
      '/\\evil.example',
      '\\/evil.example',
      'javascript:alert(1)',
      ' javascript:alert(1)',
      'data:text/html,x',
      '/\t/evil.example',
      '/\r\n//evil.example',
      '/.//evil.example',
      '/a/..//evil.example',
      '/%2e//evil.example',
      '/%2F/evil.example',
      '/%2f%2fevil.example',
      '/%5Cevil.example',
      '%2F%2Fevil.example',
      'https%3A%2F%2Fevil.example',
      'javascript%3Aalert(1)',
      'orders',
      '',
      '/login//',
      '/%6Cogin',
    ]
    const landed = crafted.flatMap((value) =>
      // As written, and percent-encoded once in the link.
      [value, fromLink(`/admin/login?redirect=${encodeURIComponent(value)}`)].map((read) => [
        value,
        signedInTarget(read),
      ]),
    )
    expect(landed.filter(([, target]) => target !== '/')).toEqual([])
    expect(signedInTarget(null)).toBe('/')
  })

  it('property: whatever the link holds, it is a path inside this admin', () => {
    const piece = fc.constantFrom(
      ...[
        '/',
        '\\',
        '.',
        '..',
        '%2e',
        '%2F',
        '%5c',
        '%',
        '\t',
        '\n',
        '\0',
        ' ',
        ':',
        '@',
        '?',
        '#',
      ],
      ...['https:', 'javascript:', 'evil.example', 'orders', 'admin', 'login', '[', 'é'],
    )
    const hostile = fc.array(piece, { maxLength: 8 }).map((parts) => parts.join(''))
    fc.assert(
      fc.property(
        fc.oneof(
          hostile,
          hostile.map((s) => `/${s}`),
          fc.string(),
        ),
        (value) => {
          const target = signedInTarget(value)
          const { inAdmin, bare } = landing(target)
          expect([inAdmin.origin, bare.origin], target).toEqual([ORIGIN, ORIGIN])
          expect(inAdmin.pathname.startsWith('/admin/'), target).toBe(true)
          expect(target, 'one leading slash, encoded or not').toMatch(/^\/(?!\/|\\|%2f|%5c)/i)
        },
      ),
      { numRuns: 1000 },
    )
  })

  // Kills: a target not encoded in the link (its `&` or `#` cut it short, its `%25` is read as `%`), or the basename
  // kept, so /admin/admin/… is asked for.
  it('property: is the page asked for, its encoded slug and its query as they were', () => {
    const page = fc
      .tuple(
        fc.constantFrom('/products/', '/orders/', '/admin/'),
        fc.string({ unit: 'grapheme', minLength: 1 }).filter((s) => s !== '.' && s !== '..'),
        fc.option(fc.string({ unit: 'grapheme', minLength: 1 }), { nil: undefined }),
      )
      .map(([lead, slug, q]) => ({
        pathname: lead + encodeURIComponent(slug),
        search: q === undefined ? '' : `?q=${encodeURIComponent(q)}`,
      }))
    fc.assert(
      fc.property(page, ({ pathname, search }) => {
        const link = signInPath({ pathname: `/admin${pathname}`, search })
        // The URL parser also writes `'` in a query as %27.
        const asked = new URL(pathname + search, ORIGIN)
        expect(signedInTarget(fromLink(link))).toBe(asked.pathname + asked.search)
      }),
    )
  })

  it('is the dashboard, with nothing kept in the link, when the page asked for is the dashboard or the sign-in itself', () => {
    const links = ['/admin', '/admin/', '/admin/login', '/admin/login/'].map((pathname) =>
      signInPath({ pathname, search: '' }),
    )
    expect(links).toEqual(links.map(() => '/login'))
    expect(['/login', '/login/', '/LOGIN?redirect=%2Forders'].map(signedInTarget)).toEqual([
      '/',
      '/',
      '/',
    ])
  })
})
