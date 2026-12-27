import { fireEvent, render } from '@solidjs/testing-library'
import { screen, waitFor } from '@testing-library/dom'
import { createSignal } from 'solid-js'
import { expect, it, vi } from 'vitest'
import { ModelPlayBar } from './ModelPlayBar'
import type { ModelPreviewController } from './useModelRuntime'

it("loads the entity's effects before Play starts, so its first state fires them", async () => {
  let finishLoading!: () => void
  const preloadEntityEffects = vi.fn(() => new Promise<void>(resolve => (finishLoading = resolve)))
  const setPlayActive = vi.fn()
  const setGameView = vi.fn()
  const [values, setValues] = createSignal<Record<string, number>>({})
  const exposed = {
    entity: () => ({
      definition: { description: { identifier: 'demo:blaze' }, controllers: {} },
      clips: {},
      hiddenBones: () => [],
      material: null,
      texture: null
    }),
    blockStates: () => [],
    scenarioValues: values,
    scenarioTracks: () => ({}),
    setScenarioValues: (next: Record<string, number>) => setValues(next),
    preloadEntityEffects,
    setPlayActive,
    setGameView
  }
  const view = render(() => (
    <ModelPlayBar
      preview={{ exposed } as unknown as ModelPreviewController}
      scenario={{ open: () => false, setOpen: vi.fn() }}
    />
  ))

  fireEvent.click(screen.getByRole('button', { name: 'Play' }))
  const loading = await screen.findByRole('button', { name: 'Loading effects' })
  expect(loading.getAttribute('aria-busy')).toBe('true')
  expect((loading as HTMLButtonElement).disabled).toBe(true)
  expect(setPlayActive).not.toHaveBeenCalled()

  finishLoading()
  await waitFor(() => expect(setPlayActive).toHaveBeenCalledWith(true))
  expect(setGameView).toHaveBeenCalledWith(true)
  expect(preloadEntityEffects).toHaveBeenCalledOnce()
  await screen.findByRole('button', { name: 'Stop' })

  fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
  await waitFor(() => expect(setPlayActive).toHaveBeenLastCalledWith(false))
  // Stopping does not wait on anything.
  expect(preloadEntityEffects).toHaveBeenCalledOnce()
  view.unmount()
})
