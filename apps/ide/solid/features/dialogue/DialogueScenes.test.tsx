import { expect, it, vi } from 'vitest'
import { fireEvent, render } from '@solidjs/testing-library'
import { screen } from '@testing-library/dom'
import { createSignal } from 'solid-js'
import { DialogueScenes } from './DialogueScenes'
import type { DialogueController } from './DialogueChoices'

it('moves a scene in a filtered list to where the scene it landed on was', async () => {
  const reorderScenes = vi.fn()
  const scene = (tag: string) => ({ scene_tag: tag, buttons: [] })
  const api = {
    diagnostics: () => [],
    scenes: () => [scene('a'), scene('b'), scene('c'), scene('d')],
    filteredScenes: () => [
      { index: 0, scene: scene('a') },
      { index: 2, scene: scene('c') },
      { index: 3, scene: scene('d') }
    ],
    sceneQuery: createSignal(''),
    selectedSceneIndex: createSignal(0),
    reorderScenes
  } as unknown as DialogueController
  const view = render(() => <DialogueScenes api={api} />)
  try {
    const first = await screen.findByRole('option', { name: /a, 0 choices/ })
    first.focus()
    fireEvent.keyDown(first, { key: ' ' })
    fireEvent.keyDown(first, { key: 'ArrowDown' })
    await Promise.resolve()
    fireEvent.keyDown(first, { key: ' ' })
    await Promise.resolve()
    expect(reorderScenes).toHaveBeenCalledWith(0, 2)
  } finally {
    view.unmount()
  }
})
