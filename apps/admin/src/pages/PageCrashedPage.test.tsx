import { render, screen } from '@testing-library/react'
import { RouterProvider, createMemoryRouter } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { router } from '@/router'

afterEach(() => vi.restoreAllMocks())

function Broken({ why }: { why: string }): never {
  throw new Error(why)
}

// Kills: a root route left with React Router's default error screen, which tells the merchant "Hey developer"; or a
// screen that hides why the page stopped.
it('a page that throws, under each of the admin’s root routes, says so, gives that error’s reason, offers a reload and never speaks to a developer', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const shown: string[] = []
  const thrown = router.routes.map((root) => `orders is undefined under ${root.path}`)
  for (const [i, { errorElement }] of router.routes.entries()) {
    const element = <Broken why={thrown[i]!} />
    const crashed = createMemoryRouter([{ path: '/', element, errorElement }])
    const { unmount } = render(<RouterProvider router={crashed} />)
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('This page stopped working')
    expect(screen.getByRole('button', { name: 'Reload' })).toBeEnabled()
    expect(document.body).not.toHaveTextContent(/developer/i)
    shown.push(screen.getByText(/^orders is undefined/).textContent)
    unmount()
  }
  expect(shown).toEqual(thrown)
  expect(thrown).toHaveLength(2)
})
