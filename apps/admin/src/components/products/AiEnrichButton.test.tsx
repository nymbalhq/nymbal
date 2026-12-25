import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { renderWithProviders } from '@/tests/render'
import { AiEnrichButton } from './AiEnrichButton'

// Enhance with AI when the server refuses the suggestion: the button shows the server's message, offers nothing to
// apply, and a second click clears the message and asks again. When it answers with warnings, each is shown and Apply
// says so. The server is faked at fetch: each enhance POST takes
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
      release({ status: 200, body: { data: { suggestion, warnings: [] } } })
      fireEvent.click(await screen.findByRole('button', { name: /apply/i }))
      expect(applied, field).toEqual([suggestion])
      expect(server.posted.map((p) => p.path)).toEqual([
        '/api/admin/products/prod-1/enhance',
        '/api/admin/products/prod-1/enhance',
      ])
    }
  })
})

describe('AC-10: a flagged suggestion does not look like a clean one', () => {
  it('AC-10: for each field, warnings are shown each on its own with Apply anyway, which applies the text as it came; the next click clears suggestion and warnings at once; with none there is a plain Apply and no warning', async () => {
    for (const field of FIELDS) {
      cleanup()
      const flagged = `Handmade in 100% cotton (${field}).`
      const clean = `A roomy linen apron (${field}).`
      const warnings = [
        "Not in this product's details: handmade, 100%, cotton. Check it is true before you apply it.",
        'Too long: 161 characters, at most 155.',
      ]
      const answer = (suggestion: string, found: string[]): Answer => ({
        status: 200,
        body: { data: { suggestion, warnings: found } },
      })
      let release: (answer: Answer) => void = () => undefined
      const later = new Promise<Answer>((resolve) => {
        release = resolve
      })
      const server = fakeServer([answer(flagged, warnings), answer(flagged, warnings), later])
      const applied: string[] = []
      renderWithProviders(
        <AiEnrichButton
          productId="prod-1"
          field={field}
          context={{ name: 'Linen Apron' }}
          onApply={(text) => void applied.push(text)}
        />,
      )
      const warningsId = `admin-product-ai-enrich-${field}-warnings`
      const ask = () => fireEvent.click(screen.getByRole('button', { name: /enhance with ai/i }))
      const applyButtons = () =>
        screen.queryAllByRole('button', { name: /apply/i }).map((b) => b.textContent?.trim())

      ask()

      const shown = await screen.findByTestId(warningsId)
      expect(shown.getAttribute('role'), field).toBe('alert')
      expect(
        warnings.map((w) => within(shown).queryByText(w)?.textContent),
        field,
      ).toEqual(warnings)
      expect(applyButtons(), field).toEqual(['Apply anyway'])
      fireEvent.click(screen.getByRole('button', { name: 'Apply anyway' }))
      expect(applied, field).toEqual([flagged])
      expect([screen.queryByTestId(warningsId), screen.queryByText(flagged)], field).toEqual([
        null,
        null,
      ])

      ask()
      await screen.findByTestId(warningsId)
      ask()

      await waitFor(() => expect(server.posted.length).toBe(3))
      expect([screen.queryByTestId(warningsId), screen.queryByText(flagged)], field).toEqual([
        null,
        null,
      ])
      release(answer(clean, []))
      await screen.findByText(clean)
      expect(applyButtons(), field).toEqual(['Apply'])
      expect(screen.queryByTestId(warningsId), field).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Apply' }))
      expect(applied, field).toEqual([flagged, clean])
    }
  })
})
