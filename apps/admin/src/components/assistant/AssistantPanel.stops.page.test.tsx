import { useState } from 'react'
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import type { ProposalView } from '@nymbalhq/types'
import { renderWithProviders } from '@/tests/render'
import { useAssistant } from '@/hooks/useAssistant'
import { AssistantPanel } from './AssistantPanel'

// The Ask panel when a turn ends because the AI provider declined the question or cut the answer at its length limit.
// A declined answer's partial text is taken off the screen and the question is never sent again, since the provider
// keeps refusing a conversation that holds it; a cut answer keeps its text and is sent back as any other. The server
// is faked at fetch (recording each turn POST) and the stream at EventSource: a test plays the frames a turn sends.

const REFUSED = {
  code: 'assistant.refused',
  message: 'The AI provider declined to answer this question',
}
const CUT = {
  code: 'assistant.answer_cut',
  message: 'The answer was cut off at the length the model may write',
}

/** An EventSource whose frames the test plays: one per turn, in the order the panel opened them. */
class ScriptedSource {
  static opened: ScriptedSource[] = []
  private readonly listeners = new Map<string, Array<(event: Event) => void>>()

  constructor(readonly url: string) {
    ScriptedSource.opened.push(this)
  }

  addEventListener(type: string, listener: (event: Event) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
  }

  close() {}

  play(event: string, data: unknown) {
    const message = new MessageEvent(event, { data: JSON.stringify(data) })
    for (const listener of this.listeners.get(event) ?? []) listener(message)
  }
}

type Sent = { messages: Array<{ role: string; content: string }> }

function fakeServer() {
  const posted: Sent[] = []
  ScriptedSource.opened = []
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input), 'http://localhost/')
    if (url.pathname === '/api/csrf') {
      return new Response(JSON.stringify({ data: { token: 'csrf-token' } }), { status: 200 })
    }
    if (url.pathname === '/api/admin/assistant/turns' && init?.method === 'POST') {
      posted.push(JSON.parse(String(init.body)) as Sent)
      return new Response(
        JSON.stringify({ data: { turnId: `turn-${posted.length}`, ticket: 't', expiresIn: 60 } }),
        { status: 200 },
      )
    }
    return new Response(JSON.stringify({ error: { code: 'not_mocked', message: url.pathname } }), {
      status: 404,
    })
  })
  vi.stubGlobal('EventSource', ScriptedSource)
  return { posted }
}

function Panel() {
  const [draft, setDraft] = useState('')
  return <AssistantPanel draft={draft} onDraftChange={setDraft} />
}

type Frame = [event: string, data: unknown]

/** Asks `question` through the panel's input and plays `frames` on its stream; waits for the turn to end. */
async function askAndPlay(question: string, frames: Frame[]) {
  const opened = ScriptedSource.opened.length
  const input = screen.getByTestId('admin-assistant-input')
  fireEvent.change(input, { target: { value: question } })
  fireEvent.keyDown(input, { key: 'Enter' })
  await waitFor(() => expect(ScriptedSource.opened.length).toBe(opened + 1))
  const source = ScriptedSource.opened.at(-1)!
  for (const [event, data] of frames) source.play(event, data)
  await waitFor(() => expect(useAssistant.getState().busy).toBe(false))
  return useAssistant.getState().exchanges.at(-1)!
}

const PROPOSAL: ProposalView = {
  id: 'prop-rename',
  tool: 'admin_products_update',
  title: 'admin.products.update',
  command: 'product.update',
  args: { id: 'prod-1', name: 'Linen Apron' },
  handles: [],
  idempotencyKey: null,
  status: 'pending',
  proposer: { userId: 'admin-1', agent: { name: 'nymbal-assistant' } },
  correlationId: 'turn-2.1',
  createdAt: '2026-12-01T10:00:00.000Z',
}

const scrollIntoView = Element.prototype.scrollIntoView

beforeEach(() => {
  useAssistant.setState({ exchanges: [], busy: false })
  Element.prototype.scrollIntoView = () => undefined
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  Element.prototype.scrollIntoView = scrollIntoView
})

describe('AC-6: a declined answer leaves the screen and the conversation; a cut one stays in both', () => {
  it('AC-6: a declined answer’s partial text disappears and its message shows, its step and proposal card stay; the next POST holds the exchange before it and neither the declined question nor its text', async () => {
    const server = fakeServer()
    renderWithProviders(<Panel />, { initialPath: '/products' })
    await askAndPlay('How many aprons are left?', [
      ['text', { delta: 'Twelve aprons are left.' }],
      ['done', { text: 'Twelve aprons are left.', steps: 1, proposals: [] }],
    ])

    const declined = await askAndPlay('Rename the apron and describe it.', [
      ['tool', { name: 'admin_products_list', title: 'admin.products.list', ok: true }],
      ['proposal', PROPOSAL],
      ['text', { delta: 'Here is a bold ' }],
      ['text', { delta: 'description that' }],
      ['error', REFUSED],
    ])

    expect([declined.state, declined.answer, declined.revealed]).toEqual(['error', '', []])
    const answers = screen.getAllByTestId('admin-assistant-answer')
    expect(answers.map((a) => a.textContent)).toEqual(['Twelve aprons are left.', ''])
    expect(screen.queryByText(/bold description/)).toBeNull()
    expect(screen.getByTestId('admin-assistant-error').textContent).toBe(REFUSED.message)
    expect(screen.getAllByTestId('admin-assistant-step').map((s) => s.dataset['tool'])).toEqual([
      'admin_products_list',
    ])
    expect(screen.getByTestId(`admin-assistant-proposal-${PROPOSAL.id}`).textContent).toContain(
      PROPOSAL.command,
    )

    await askAndPlay('What else is low?', [
      ['text', { delta: 'Nothing else.' }],
      ['done', { text: 'Nothing else.', steps: 1, proposals: [] }],
    ])

    expect(server.posted.length).toBe(3)
    expect(server.posted[2]!.messages).toEqual([
      { role: 'user', content: 'How many aprons are left?' },
      { role: 'assistant', content: 'Twelve aprons are left.' },
      { role: 'user', content: 'What else is low?' },
    ])
  })

  it('AC-6: a cut answer keeps its text with its message, and the next POST holds its question and its text', async () => {
    const server = fakeServer()
    renderWithProviders(<Panel />, { initialPath: '/products' })

    const cut = await askAndPlay('Describe every apron.', [
      ['text', { delta: 'The Linen Apron is ' }],
      ['text', { delta: 'cut from' }],
      ['error', CUT],
    ])
    await askAndPlay('Go on.', [
      ['text', { delta: 'Washed linen.' }],
      ['done', { text: 'Washed linen.', steps: 1, proposals: [] }],
    ])

    expect([cut.state, cut.answer]).toEqual(['error', 'The Linen Apron is cut from'])
    expect(screen.getAllByTestId('admin-assistant-answer')[0]!.textContent).toBe(cut.answer)
    expect(screen.getByTestId('admin-assistant-error').textContent).toBe(CUT.message)
    expect(server.posted[1]!.messages).toEqual([
      { role: 'user', content: 'Describe every apron.' },
      { role: 'assistant', content: cut.answer },
      { role: 'user', content: 'Go on.' },
    ])
  })

  it('AC-6: property: for any run of answered, cut and declined exchanges, the next POST holds every exchange but the declined ones, each with its text, in order, the new question last', async () => {
    const exchange = fc.record({
      ending: fc.constantFrom('done', 'cut', 'refused'),
      words: fc.array(fc.constantFrom('stock', 'apron', 'linen', 'twelve', 'sold', 'blue'), {
        minLength: 1,
        maxLength: 4,
      }),
    })
    await fc.assert(
      fc.asyncProperty(fc.array(exchange, { minLength: 1, maxLength: 4 }), async (run) => {
        cleanup()
        useAssistant.setState({ exchanges: [], busy: false })
        const server = fakeServer()
        renderWithProviders(<Panel />, { initialPath: '/products' })

        for (const [i, { ending, words }] of run.entries()) {
          const text = words.join(' ')
          await askAndPlay(`Question ${i}?`, [
            ['text', { delta: text }],
            ending === 'done'
              ? ['done', { text, steps: 1, proposals: [] }]
              : ['error', ending === 'cut' ? CUT : REFUSED],
          ])
        }
        await askAndPlay('Last question?', [['done', { text: '', steps: 1, proposals: [] }]])

        expect(server.posted.at(-1)!.messages).toEqual([
          ...run.flatMap(({ ending, words }, i) =>
            ending === 'refused'
              ? []
              : [
                  { role: 'user', content: `Question ${i}?` },
                  { role: 'assistant', content: words.join(' ') },
                ],
          ),
          { role: 'user', content: 'Last question?' },
        ])
      }),
      { numRuns: 25 },
    )
  }, 60_000)
})
