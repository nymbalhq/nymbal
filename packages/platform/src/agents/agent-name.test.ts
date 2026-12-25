import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { cleanAgent } from './agent-name.js'

// An agent names itself, and its name is shown to the admin beside what it asks for: text of the agent's own choosing
// on the line a decision is read from. The cleaned name is short, stays on its line and reads left to right.

const NAME_LIMIT = 64
const VERSION_LIMIT = 32
/** One line of the characters a name keeps: letters and digits of any script, a space and `. _ - / + @ : ( )`. */
const KEPT = /^[\p{L}\p{N} ._\-/+@:()]*$/u
const EDGE_SPACE = /^ | $/
/** Half of a character that takes two code units. */
const HALF = /\p{Cs}/u
/** A character that draws nothing, so a name of them reads as no name. */
const INVISIBLE = /\p{Default_Ignorable_Code_Point}/u

const lengthOf = (s: string) => [...s].length

/** Text as an agent may send it: any code unit, with the characters that reorder, break or empty a line in reach. */
const hostile = fc
  .array(
    fc.oneof(
      { weight: 4, arbitrary: fc.string({ maxLength: 30 }) },
      { weight: 2, arbitrary: fc.string({ unit: 'binary', maxLength: 30 }) },
      {
        weight: 3,
        arbitrary: fc.constantFrom(
          '\u202E',
          '\u2066',
          '\u0000',
          '\n',
          '\r\n',
          '\t',
          '    ',
          '\uD800',
          '\u{20000}',
          '\u200B',
          '\u3164',
          'x'.repeat(63),
        ),
      },
    ),
    { maxLength: 12 },
  )
  .map((parts) => parts.join(''))

const kept = fc
  .array(fc.constantFrom(...'abzAZ09éßЖ東あ٣._-/+@:() '.split(''), '\u{20000}'), {
    minLength: 1,
    maxLength: NAME_LIMIT,
  })
  .map((chars) => chars.join('').replace(/ +/g, ' ').trim())
  .filter((name) => name !== '')

describe('AC-7: the name an agent gives itself is short and stays on its line', () => {
  // Kills: a name that fills the card, one that reorders or breaks its line, a cut that leaves half a character or a
  // space at the end, a version left as it was sent.
  it('AC-7: property: for any name and version the name is 1 to 64 characters of the kept set and the version at most 32 or absent, with no space at either end, no run of spaces and no half character; cleaning again changes nothing', () => {
    fc.assert(
      fc.property(hostile, fc.option(hostile, { nil: undefined }), (name, version) => {
        const cleaned = cleanAgent({ name, ...(version !== undefined && { version }) })

        expect(lengthOf(cleaned.name)).toBeGreaterThanOrEqual(1)
        expect(lengthOf(cleaned.name)).toBeLessThanOrEqual(NAME_LIMIT)
        expect(cleaned.version ?? 'none').not.toBe('')
        expect(lengthOf(cleaned.version ?? '')).toBeLessThanOrEqual(VERSION_LIMIT)
        for (const said of [cleaned.name, cleaned.version ?? 'none']) {
          expect(said).toMatch(KEPT)
          expect(said).not.toMatch(EDGE_SPACE)
          expect(said).not.toContain('  ')
          expect(said).not.toMatch(HALF)
          expect(said).not.toMatch(INVISIBLE)
        }
        expect(cleanAgent(cleaned)).toEqual(cleaned)
      }),
      {
        numRuns: 500,
        examples: [
          [`${'x'.repeat(63)} y`, `${'1'.repeat(31)} 2`],
          [`${'x'.repeat(63)}\u{20000}\u{20000}`, `${'1'.repeat(31)}\u{20000}\u{20000}`],
          ['\u202E\u2066\u0000\n', '\u202E'],
          ['', ''],
        ],
      },
    )
  })

  // Kills: a cut or a filter that changes an honest client's name, so its rows no longer say who asked.
  it('AC-7: property: a name of kept characters within the limit is unchanged, and so is its version', () => {
    fc.assert(
      fc.property(kept, (name) => {
        const version = [...name].slice(0, VERSION_LIMIT).join('').trim()
        expect(cleanAgent({ name, version })).toEqual({ name, version })
      }),
      {
        numRuns: 200,
        examples: [['claude-ai'], ['Claude Code'], ['nymbal-mcp'], [`${'x'.repeat(63)}\u{20000}`]],
      },
    )
  })

  it('AC-7: what is dropped closes up, a run of spaces is one, a cut is trimmed again, and a name with nothing left is mcp-client with no version', () => {
    const names = (sent: string) => cleanAgent({ name: sent }).name
    const long = 'x'.repeat(63)

    expect(names('evil\u202Etnega\n\u0000bot')).toBe('eviltnegabot')
    expect(names('  Shop \u2066  Helper  ')).toBe('Shop Helper')
    expect(names(`${long} then more`)).toBe(long)
    expect(cleanAgent({ name: 'n'.repeat(5000), version: '1'.repeat(5000) })).toEqual({
      name: 'n'.repeat(NAME_LIMIT),
      version: '1'.repeat(VERSION_LIMIT),
    })
    expect(names(`${long}\u{20000}y`)).toBe(`${long}\u{20000}`)
    for (const nothing of ['', '     ', '\n\u202E\u0000', '\uD800', '\u3164', '\u115F\uFFA0']) {
      expect(cleanAgent({ name: nothing, version: nothing })).toEqual({ name: 'mcp-client' })
    }
  })
})
