import { fireEvent, render } from '@solidjs/testing-library'
import { screen, waitFor } from '@testing-library/dom'
import { createSignal, flush, OBSERVE } from 'solid-js'
import { expect, it, vi } from 'vitest'
import { ModelAnimation } from './ModelAnimation'
import type { ModelController } from './useModelRuntime'

it('shows the current Model animation and onion labels across fresh controller option records', async () => {
  const [state, setState] = createSignal({
    path: 'RP/animations/walk.animation.json',
    mode: 'neighbors' as 'previous' | 'neighbors' | 'neighbors_rest',
    revision: 0
  })
  const changed = vi.fn()
  const api = {
    get animationClips() {
      const value = state()
      return {
        animateStatus: null,
        diagnostics: [],
        activeAnimationPath: value.path,
        connectedAnimationPaths: [
          'RP/animations/walk.animation.json',
          'RP/animations/run.animation.json'
        ],
        animationImportPath: null,
        animationDocument: null,
        animationIds: [],
        animationDirty: false,
        selectAnimationFile: (path: string) => {
          changed(path)
          setState(current => ({ ...current, path }))
        },
        setAnimationImportPath: () => {}
      }
    },
    get animationPlayback() {
      return {
        animatePlaybackSpeed: 1,
        onionEnabled: true,
        onionMode: state().mode,
        onionOpacity: 0.4,
        onionKeyedBonesOnly: false,
        setOnionMode: (mode: 'previous' | 'neighbors' | 'neighbors_rest') =>
          setState(current => ({ ...current, mode })),
        setAnimatePlaybackSpeed: () => {},
        setOnionEnabled: () => {},
        setOnionOpacity: () => {},
        setOnionKeyedBonesOnly: () => {}
      }
    }
  } as unknown as ModelController
  const capture = OBSERVE!.diagnostics.capture()
  const view = render(() => <ModelAnimation api={api} />)
  try {
    const file = view.getByRole('combobox', { name: 'Animation file' })
    const mode = view.getByRole('combobox', { name: 'Onion mode' })
    expect([file.textContent, mode.textContent]).toEqual(['walk.animation.json', 'Neighbors'])
    setState(current => ({ ...current, revision: current.revision + 1 }))
    flush()
    expect(view.getByRole('combobox', { name: 'Animation file' })).toBe(file)
    expect(view.getByRole('combobox', { name: 'Onion mode' })).toBe(mode)
    expect([file.textContent, mode.textContent]).toEqual(['walk.animation.json', 'Neighbors'])
    setState(current => ({
      ...current,
      path: 'RP/animations/run.animation.json',
      mode: 'neighbors_rest'
    }))
    flush()
    expect([file.textContent, mode.textContent]).toEqual([
      'run.animation.json',
      'Neighbors and rest'
    ])
    fireEvent.keyDown(file, { key: 'ArrowDown' })
    await waitFor(() =>
      expect(screen.queryByRole('option', { name: 'walk.animation.json' })).not.toBeNull()
    )
    fireEvent.click(screen.getByRole('option', { name: 'walk.animation.json' }))
    flush()
    expect(changed).toHaveBeenCalledExactlyOnceWith('RP/animations/walk.animation.json')
    expect(file.textContent).toBe('walk.animation.json')
    expect(
      capture.events.filter(event =>
        /STRICT_READ_UNTRACKED|PRIMITIVE_IN_EFFECT_CALLBACK|NO_OWNER/.test(event.code)
      )
    ).toEqual([])
  } finally {
    capture.stop()
  }
})
