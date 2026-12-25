import fc from 'fast-check'
import { expect, it } from 'vitest'
import { urlPath } from './url-path'

const ORIGIN = 'https://shop.test'

// Kills: a value put in as it is, so `%` is a malformed URL, `/` another segment, `?` and `#` the end of the path; or
// one encoded twice.
it('property: whatever a value holds, it is one segment of the path, and decoding that segment gives the value back', () => {
  // The URL parser takes `.` and `..` as dot segments however they are written.
  const value = fc
    .oneof(
      fc.string({ unit: 'grapheme', minLength: 1 }),
      fc.string({ unit: fc.constantFrom(...'%25/?#+ \\.é亚'), minLength: 1 }),
    )
    .filter((s) => s !== '.' && s !== '..')
  fc.assert(
    fc.property(value, value, (a, b) => {
      const url = new URL(urlPath`/api/admin/products/${a}/notes/${b}`, ORIGIN)
      const segments = url.pathname.split('/')
      expect(segments.map(decodeURIComponent)).toEqual([
        '',
        'api',
        'admin',
        'products',
        a,
        'notes',
        b,
      ])
      expect(url.search + url.hash).toBe('')
    }),
  )
})
