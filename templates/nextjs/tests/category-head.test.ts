import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { categoryHead, guideParagraphs } from '@/lib/seo'

// The category page's <title> and meta description (nextjs): the category's own when it has them, today's strings when
// both are blank. A set SEO title is absolute, so the layout's "%s | Nymbal" template does not wrap it.
// And its buying guide's paragraphs: plain text, separated by blank lines.

const nonBlank = fc
  .string({ minLength: 1, maxLength: 70 })
  .filter((s) => s !== '' && s === s.trim())
const blank = fc.constantFrom('', ' ', '   ', '\t', '\n ')
const either = fc.oneof(nonBlank, blank)

const category = fc.record({
  name: fc.stringMatching(/^[A-Z][a-z]{1,12}( [A-Z][a-z]{1,12}){0,2}$/),
  description: either,
  seoTitle: either,
  seoDescription: either,
})

describe('AC-4: categoryHead (nextjs)', () => {
  // Kills: a blank SEO title that empties the <title>, or a set one that still gets the store's suffix.
  it('AC-4: property: a non-blank seoTitle is the title with absolute true; a blank or whitespace-only one gives the name alone, for the layout template to wrap, not absolute', () => {
    fc.assert(
      fc.property(category, (c) => {
        const head = categoryHead(c)
        const set = c.seoTitle.trim() !== ''
        expect([head.title, head.absolute]).toEqual(set ? [c.seoTitle, true] : [c.name, false])
      }),
      { numRuns: 300 },
    )
  })

  // Kills: `??` over a field that is '' and never null, which leaves the meta description empty.
  it('AC-4: property: the description is the first of seoDescription, description and "Browse <name> products." that is not blank', () => {
    fc.assert(
      fc.property(category, (c) => {
        const first = [c.seoDescription, c.description, `Browse ${c.name} products.`].find(
          (text) => text.trim() !== '',
        )
        expect(categoryHead(c).description).toBe(first)
      }),
      { numRuns: 300 },
    )
  })
})

const space = fc.constantFrom('', ' ', '  ', '\t')
const newline = fc.constantFrom('\n', '\r\n')
/** The end of a paragraph's line and one or more blank lines, each empty or holding only spaces. */
const gap = fc
  .tuple(newline, fc.array(fc.tuple(space, newline), { minLength: 1, maxLength: 3 }))
  .map(([end, lines]) => end + lines.flat().join(''))
const paragraph = fc.string({ minLength: 1, maxLength: 80 }).filter((s) => s.trim() !== '')

describe('AC-5: guideParagraphs (nextjs)', () => {
  // Kills: a split on "\n\n" alone, which a Windows line ending or a line of spaces defeats, so two paragraphs merge;
  // two blank lines that make an empty <p>.
  it('AC-5: property: paragraphs joined by one or more blank lines, with stray spaces and either line ending, come back trimmed and in order', () => {
    fc.assert(
      fc.property(
        fc.array(fc.tuple(space, paragraph, space, gap), { minLength: 1, maxLength: 6 }),
        (parts) => {
          const guide = parts
            .map(([before, text, after, between], i) =>
              i === parts.length - 1 ? before + text + after : before + text + after + between,
            )
            .join('')
          expect(guideParagraphs(guide)).toEqual(parts.map(([, text]) => text.trim()))
        },
      ),
      { numRuns: 300 },
    )
  })

  // Kills: an empty paragraph for a blank guide, and a paragraph broken at every line ending.
  it('AC-5: an empty or whitespace-only guide has no paragraphs, and a single line ending does not start a new one', () => {
    const blanks = ['', ' ', '\n', ' \r\n\r\n\t\n']
    expect(blanks.map((guide) => guideParagraphs(guide))).toEqual(blanks.map(() => []))
    expect(guideParagraphs('One line\nand its next.\n\nThen another.')).toHaveLength(2)
  })
})
