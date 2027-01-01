import { expect, it, vi } from 'vitest'
import { fireEvent, render } from '@solidjs/testing-library'
import { screen } from '@testing-library/dom'
import { createSignal } from 'solid-js'
import { DialogueScenes } from './DialogueScenes'
import type { DialogueController } from '../runtime/createDialogueStudio'

it('moves a scene in a filtered list to where the scene it landed on was', async () => {
  const reorderScenes = vi.fn()
  const scene = (tag: string) => ({ scene_tag: tag, buttons: [] })
  const [sceneQuery, setSceneQuery] = createSignal('')
  const [selectedSceneIndex, setSelectedSceneIndex] = createSignal(0)
  const api = {
    diagnostics: () => [],
    scenes: () => [scene('a'), scene('b'), scene('c'), scene('d')],
    filteredScenes: () => [
      { index: 0, scene: scene('a') },
      { index: 2, scene: scene('c') },
      { index: 3, scene: scene('d') }
    ],
    sceneQuery,
    setSceneQuery,
    selectedSceneIndex,
    setSelectedSceneIndex,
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

it('keeps only a viewport of options and follows End, Home and readonly Space', async () => {
  const entries = Array.from({ length: 2000 }, (_, index) => ({
    index,
    scene: { scene_tag: 'tag' + index },
    issues: []
  }))
  const [selectedSceneIndex, setSelectedSceneIndex] = createSignal(0)
  const [sceneQuery, setSceneQuery] = createSignal('')
  const api = {
    sceneQuery,
    setSceneQuery,
    selectedSceneIndex,
    setSelectedSceneIndex,
    filteredScenes: () => entries,
    reorderScenes: vi.fn()
  } as unknown as DialogueController
  const view = render(() => <DialogueScenes api={api} readOnly />)
  try {
    const first = await screen.findByRole('option', { name: /tag0,/ })
    expect(screen.getAllByRole('option').length).toBeLessThan(32)
    expect(first.getAttribute('aria-setsize')).toBe('2000')
    first.focus()
    fireEvent.keyDown(first, { key: 'End' })
    const last = await screen.findByRole('option', { name: /tag1999,/ })
    expect(last.getAttribute('aria-posinset')).toBe('2000')
    expect(selectedSceneIndex()).toBe(1999)
    fireEvent.keyDown(last, { key: ' ' })
    fireEvent.keyDown(last, { key: 'Home' })
    await Promise.resolve()
    expect(selectedSceneIndex()).toBe(0)
    expect(api.reorderScenes).not.toHaveBeenCalled()
  } finally {
    view.unmount()
  }
})
