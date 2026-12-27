// Reads: apps/docs/src/content/docs/agents.md, apps/docs/src/content/docs/assistant-data.md, packages/config/src/schema.ts
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DEFAULT_CUSTOMER_FIELDS } from '../../packages/config/src/schema'
import { ROOT } from './adapter-table'

// AC-9: the agents and assistant-data pages name the customer fields an admin's MCP client is not sent by default, read
// from the config so the pages follow it. Links and private words stay public-docs.test.ts's.

const DOCS = 'apps/docs/src/content/docs/'
const PAGES = [`${DOCS}agents.md`, `${DOCS}assistant-data.md`] as const

const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8')
const paragraphs = (text: string): string[] => text.split(/\n\s*\n/)

/** The default fields a paragraph on withholding names, in the config's order: those of the paragraph naming most. */
function namedDefaults(text: string): string[] {
  const named = paragraphs(text)
    .filter((p) => /agents\.mcp\.withhold|withh/i.test(p) && /\bdefault/i.test(p))
    .map((p) =>
      DEFAULT_CUSTOMER_FIELDS.filter((field: string) => new RegExp(`\\b${field}`, 'i').test(p)),
    )
  return named.sort((a, b) => b.length - a.length)[0] ?? []
}

describe('AC-9: the docs say what agents are not sent', () => {
  // Kills: a default field the docs do not name.
  it('AC-9: agents.md and assistant-data.md each name the default withheld fields', () => {
    expect(PAGES.map((page) => namedDefaults(read(page)))).toEqual(
      PAGES.map(() => [...DEFAULT_CUSTOMER_FIELDS]),
    )
  })
})
