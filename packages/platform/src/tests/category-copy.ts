// A category's buying guide as the tests write one: plain English with no claim, number, price, link or stock phrase,
// in paragraphs a blank line apart, or grown to an exact length in Unicode code points. No imports, so the CLI's tests
// may use it too.

export const cp = (s: string): number => [...s].length

/** Words of a guide that state nothing a product would have to support. */
export const GUIDE_WORDS = [
  'roomy',
  'sturdy',
  'simple',
  'daily',
  'pocket',
  'strap',
  'handle',
  'shape',
  'light',
  'tidy',
  'travel',
  'weekend',
  'commute',
  'carry',
  'steady',
  'gentle',
  'quiet',
  'useful',
  'padded',
  'rounded',
] as const

/** A guide that meets every rule for a category called `name`: two paragraphs, a little over 400 characters. */
export function goodGuide(name: string): string {
  return [
    `Choosing from ${name} starts with where it will go. Think about the days it has to cover, how much it needs to hold, and whether it will be carried in the hand or over the shoulder.`,
    'Look at the pockets next. A pocket near the top keeps small things within reach, while a wide base helps it stand up on its own. Try the strap at a few lengths, and pick the shape that still feels light once it is full.',
    'If you are between two sizes, take the one that leaves a little room to spare.',
  ].join('\n\n')
}

/**
 * The paragraphs of a guide of exactly `length` code points once joined by a blank line (`\n\n`), the first opening
 * with `name`, their words taken from `words` in turn.
 */
export function guideBlocks(
  name: string,
  paragraphs: number,
  length: number,
  words: readonly string[] = GUIDE_WORDS,
): string[] {
  let next = 0
  const word = () => words[next++ % words.length]!
  const blocks = Array.from({ length: paragraphs }, (_, i) =>
    i === 0 ? `${name} ${word()} ${word()}` : `${word()} ${word()} ${word()}`,
  )
  const left = () => length - cp(blocks.join('\n\n'))
  if (left() < 0) throw new Error(`${paragraphs} paragraphs do not fit in ${length} characters`)
  for (let i = 0; left() > 0; i = (i + 1) % blocks.length) {
    const w = word()
    if (left() >= cp(w) + 1) blocks[i] += ` ${w}`
    else blocks[i] += left() >= 2 ? ' a' : '.'
  }
  return blocks
}

/** `guideBlocks` as one text. */
export const guideOf = (...args: Parameters<typeof guideBlocks>): string =>
  guideBlocks(...args).join('\n\n')
