import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { renderWithProviders } from '@/tests/render'
import { AiEnrichButton } from './AiEnrichButton'

// Enhance with AI when the server refuses the suggestion: the button shows the server's message, offers nothing to
// apply, and a second click clears the message and asks again. The server is faked at fetch: each enhance POST takes
// the next answer a test queued, which may wait until the test releases it.

const FIELDS = ['description', 'alt', 'title', 'seoDescription'] as const

type Answer = { status: number; body: unknown }

function fakeServer(answers: Array<Answer | Promise<Answer>>) {
  const posted: Array<{ path: string; body: unknown }> = []
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input), 'http://localhost/')
    if (url.pathname === '/api/csrf') {
      return new Response(JSON.stringify({ data: { token: 'csrf-token' } }), { status: 200 })
    }
    if (url.pathname.endsWith('/enhance') && init?.method === 'POST') {
      posted.push({ path: url.pathname, body: JSON.parse(String(init.body)) })
      const answer = await answers.shift()
      if (answer === undefined) throw new Error('no answer queued')
      return new Response(JSON.stringify(answer.body), { status: answer.status })
    }
    return new Response(JSON.stringify({ error: { code: 'not_mocked', message: url.pathname } }), {
      status: 404,
    })
  })
  return { posted }
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('AC-12: a failed Enhance shows why, offers no Apply, and works again', () => {
  it('AC-12: for each field, a 502 shows the server’s message under the button with no Apply; the next click clears it at once, and its suggestion can be applied', async () => {
    for (const field of FIELDS) {
      cleanup()
      const refused = {
        code: 'admin.enhance_cut',
        message: `The ${field} suggestion was cut off at the length the model may write`,
      }
      const suggestion = `A roomy linen apron (${field}).`
      let release: (answer: Answer) => void = () => undefined
      const later = new Promise<Answer>((resolve) => {
        release = resolve
      })
      const server = fakeServer([{ status: 502, body: { error: refused } }, later])
      const applied: string[] = []
      renderWithProviders(
        <AiEnrichButton
          productId="prod-1"
          field={field}
          context={{ name: 'Linen Apron' }}
          onApply={(text) => void applied.push(text)}
        />,
      )
      const errorId = `admin-product-ai-enrich-${field}-error`
      const button = () => screen.getByRole('button', { name: /enhance with ai/i })

      fireEvent.click(button())

      const shown = await screen.findByTestId(errorId)
      expect(shown.textContent, field).toBe(refused.message)
      expect(screen.queryByRole('button', { name: /apply/i }), field).toBeNull()
      await waitFor(() => expect((button() as HTMLButtonElement).disabled).toBe(false))

      fireEvent.click(button())

      await waitFor(() => expect(server.posted.length).toBe(2))
      expect(screen.queryByTestId(errorId), field).toBeNull()
      release({ status: 200, body: { data: { suggestion } } })
      fireEvent.click(await screen.findByRole('button', { name: /apply/i }))
      expect(applied, field).toEqual([suggestion])
      expect(server.posted.map((p) => p.path)).toEqual([
        '/api/admin/products/prod-1/enhance',
        '/api/admin/products/prod-1/enhance',
      ])
    }
  })
})
