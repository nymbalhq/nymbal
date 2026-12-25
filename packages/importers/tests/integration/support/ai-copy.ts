import type { AiAdapter } from '@nymbalhq/types'
import type { Rec, RecordedStore } from './recorded-store.js'

// A scripted model for AI enrichment: it reads the product's name from the request's `Name:` line and answers what
// the test's script returns for it, or rejects with it. Every request is kept with its system text and user turn.
// `complete` refuses: enrichment asks through `chat`.

export interface CopyRequest {
  name: string
  system: string
  user: string
}

export type CopyScript = (name: string, req: CopyRequest) => string | Error

export function copyStandIn(script: CopyScript): {
  ai: AiAdapter
  requests: CopyRequest[]
  setScript(next: CopyScript): void
} {
  const requests: CopyRequest[] = []
  let current = script
  const ai: AiAdapter = {
    kind: 'ai',
    providerName: 'scripted',
    capabilities: () => ['complete', 'chat'],
    producesEvents: [],
    consumesEvents: [],
    initialize: async () => undefined,
    healthCheck: async () => ({ status: 'healthy' }),
    embed: async (texts) => texts.map(() => [0]),
    complete: async () => {
      throw new Error('enrichment asks through chat')
    },
    chat: async (messages, opts) => {
      const user = messages
        .filter((m) => m.role === 'user')
        .map((m) => m.content)
        .join('\n')
      const req = { name: /^Name: (.*)$/m.exec(user)?.[1] ?? '', system: opts?.system ?? '', user }
      requests.push(req)
      const reply = current(req.name, req)
      if (reply instanceof Error) throw reply
      return {
        text: reply,
        stopReason: 'end',
        usage: { inputTokens: 1, outputTokens: 1 },
        model: 'scripted',
        toolCalls: [],
      }
    },
  }
  return {
    ai,
    requests,
    setScript(next) {
      current = next
    },
  }
}

/** Copy built from the name alone: it claims nothing the name does not and meets every SEO rule. */
export function groundedCopy(name: string): {
  description: string
  shortDescription: string
  seoTitle: string
  seoDescription: string
} {
  return {
    description: `The ${name}.`,
    shortDescription: `${name}.`,
    seoTitle: name,
    seoDescription: `${name}, shown here with a simple shape, an easy feel and a plain finish for everyday use.`,
  }
}

const plain = (html: unknown) =>
  String(html ?? '')
    .replace(/<[^>]*>/g, ' ')
    .trim()

/** The WooCommerce ids of the recorded products with a description, a short description or an attribute value. */
export function withSomethingToWriteFrom(store: RecordedStore): number[] {
  return store.products
    .filter(
      (p) =>
        plain(p['description']) !== '' ||
        plain(p['short_description']) !== '' ||
        (p['attributes'] as Rec[]).some((a) =>
          (a['options'] as string[]).some((o) => o.trim() !== ''),
        ),
    )
    .map((p) => p['id'] as number)
}
