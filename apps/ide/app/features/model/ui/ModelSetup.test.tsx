import { fireEvent, render } from '@solidjs/testing-library'
import { screen, waitFor } from '@testing-library/dom'
import { flush } from 'solid-js'
import { expect, it, vi } from 'vitest'
import { ModelEntitySetupCard } from './ModelSetup'
import type { ModelController, ModelPreviewController } from './useModelRuntime'

it('sets up the identifier that was typed before the field was left', async () => {
  const setupEntity = vi.fn(async () => ({ error: 'Stopped by the test' }))
  const api = { activeGeometry: () => null } as unknown as ModelController
  const preview = {
    exposed: {
      geometryBlock: () => null,
      projectNamespace: () => 'demo',
      setupSuggestions: async () => ['demo:crab'],
      setupEntity
    }
  } as unknown as ModelPreviewController
  render(() => (
    <ModelEntitySetupCard api={api} preview={preview} onClose={() => {}} onOpenOwner={() => {}} />
  ))
  const field = screen.getByRole<HTMLInputElement>('combobox', { name: 'Identifier' })
  field.focus()
  fireEvent.input(field, { target: { value: 'demo:lobster' } })
  flush()
  await screen.findByRole('listbox')
  const create = screen.getByRole('button', { name: /^(Create|Set up|Make)/ })
  create.focus()
  await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
  expect(field.value).toBe('demo:lobster')
  fireEvent.click(create)
  await waitFor(() =>
    expect(setupEntity).toHaveBeenCalledWith(
      expect.objectContaining({ identifier: 'demo:lobster' })
    )
  )
})
