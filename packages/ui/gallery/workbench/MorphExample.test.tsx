import { fireEvent, render } from '@solidjs/testing-library'
import { waitFor } from '@testing-library/dom'
import { afterEach, expect, it, vi } from 'vite-plus/test'
import { MorphExample } from './MorphExample'

afterEach(() => vi.unstubAllGlobals())
it('can replay pill-only entry and exit and resets an expanded example before hiding', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true }))
  const view = render(() => <MorphExample />)
  await waitFor(() =>
    expect(view.getByRole('button', { name: '3 changes to review' })).toBeDefined()
  )
  fireEvent.click(view.getByRole('button', { name: 'Hide pill' }))
  await waitFor(() =>
    expect(view.queryByRole('button', { name: '3 changes to review' })).toBeNull()
  )
  fireEvent.click(view.getByRole('button', { name: 'Show pill' }))
  await waitFor(() =>
    expect(view.getByRole('button', { name: '3 changes to review' })).toBeDefined()
  )
  fireEvent.click(view.getByRole('button', { name: '3 changes to review' }))
  await waitFor(() => expect(view.getByRole('textbox', { name: 'Example message' })).toBeDefined())
  fireEvent.click(view.getByRole('button', { name: 'Hide pill' }))
  await waitFor(() => expect(view.queryByRole('textbox', { name: 'Example message' })).toBeNull())
  fireEvent.click(view.getByRole('button', { name: 'Show pill' }))
  await waitFor(() =>
    expect(view.getByRole('button', { name: '3 changes to review' })).toBeDefined()
  )
  expect(view.queryByRole('textbox', { name: 'Example message' })).toBeNull()
})
