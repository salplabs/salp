import { describe, expect, it, vi } from 'vitest'
import { createModelEditorActions } from './modelActions'
import {
  resolveEditorActionEntries,
  resolveActionGroups,
  resolveActionValue
} from '~/workbench/editor/editorActions'
import type { EditorPaneHandle } from '~/workbench/editor/editorRegistry'
import type { ModelEditActionState } from './modelActions'

const state: ModelEditActionState = {
  tool: 'select',
  panel: 'none',
  outlinerCollapsed: false,
  snap: false,
  hasSelection: true,
  canAddToBone: true,
  selectionKind: 'cube',
  cameraView: 'perspective',
  animate: {
    animationIds: ['idle'],
    selectedAnimation: 'idle',
    playing: false,
    time: 0,
    length: 1
  }
}

describe('Model Studio actions', () => {
  it('keeps the requested group order and removes Orbit', () => {
    const groups = createModelEditorActions(state, () => ({}))
    expect(groups.map(group => group.id)).toEqual([
      'model.structure',
      'model.positioning',
      'model.panels'
    ])
    const actions = groups.flatMap(group => group.actions)
    expect(actions.some(action => action.id === 'model.tool.orbit')).toBe(false)
    expect(actions.find(action => action.id === 'model.duplicateCube')?.surfaces?.tabBar).toBe(
      false
    )
    expect(actions.find(action => action.id === 'model.tool.select')?.icon).toBe(
      'i-lucide-mouse-pointer-2'
    )
  })

  it('keeps transport actions in the local group for timeline rendering while hiding them from the tab bar', () => {
    const panel = createModelEditorActions(state, () => ({})).find(
      group => group.id === 'model.panels'
    )!
    const transport = panel.actions.filter(action => action.id.startsWith('model.animate.'))
    expect(transport.map(action => action.id)).toEqual([
      'model.animate.togglePlayback',
      'model.animate.stop',
      'model.animate.keyframe'
    ])
    expect(transport.every(action => action.surfaces?.tabBar === false)).toBe(true)
    expect(
      resolveEditorActionEntries(panel).some(
        entry => !('type' in entry) && entry.id === 'model.animate.stop'
      )
    ).toBe(false)
  })

  it('keeps clip Stop enabled for a selected paused animation', () => {
    const animateState: ModelEditActionState = {
      ...state,
      panel: 'animate',
      animate: {
        ...state.animate!,
        playing: false,
        playingIds: ['idle']
      }
    }
    const panel = createModelEditorActions(animateState, () => ({})).find(
      group => group.id === 'model.panels'
    )!
    const stop = panel.actions.find(action => action.id === 'model.animate.stop')!

    expect(resolveActionValue(stop.disabled, true)).toBe(false)
  })

  it('updates playback labels/icons from state', () => {
    const groups = createModelEditorActions(state, () => ({}))
    const playback = groups
      .find(group => group.id === 'model.panels')!
      .actions.find(action => action.id === 'model.animate.togglePlayback')!
    const deleteSelection = groups
      .find(group => group.id === 'model.structure')!
      .actions.find(action => action.id === 'model.deleteSelection')!
    expect(resolveActionValue(playback.icon, '')).toBe('i-lucide-play')
    expect(resolveActionValue(deleteSelection.disabled, true)).toBe(false)

    state.panel = 'animate'
    state.animate!.playing = true
    state.hasSelection = false
    expect(resolveActionValue(playback.icon, '')).toBe('i-lucide-pause')
    expect(resolveActionValue(deleteSelection.disabled, true)).toBe(true)
  })
  it('exposes Perspective as a nested action group', () => {
    const perspective = createModelEditorActions(state, () => ({
      capabilities: { model: { setCameraView: () => {} } }
    }))
      .find(group => group.id === 'model.positioning')!
      .actions.find(action => action.id === 'model.camera.view')!
    expect(perspective.run).toBeDefined()
    expect(resolveActionGroups(perspective)[0]!.actions.map(action => action.id)).toEqual([
      'model.camera.perspective',
      'model.camera.front',
      'model.camera.back',
      'model.camera.right',
      'model.camera.left',
      'model.camera.top',
      'model.camera.bottom'
    ])
  })

  it('resolves model capabilities when an action runs', () => {
    const pane: EditorPaneHandle = {}
    const groups = createModelEditorActions(state, () => pane)
    const setTool = vi.fn()
    pane.capabilities = { model: { setTool } }

    groups
      .find(group => group.id === 'model.positioning')!
      .actions.find(action => action.id === 'model.tool.move')!
      .run?.()

    expect(setTool).toHaveBeenCalledWith('move')
  })
})

it('exposes live explicit toggle semantics for model tools, viewport and playback', () => {
  const current: ModelEditActionState = {
    ...state,
    tool: 'select',
    snap: false,
    viewport: {
      projection: 'perspective',
      wireframe: false,
      grid: true,
      transformSpace: 'local',
      snapStep: 1,
      rotationSnapStep: 15,
      keepUvFitted: true
    },
    animate: { ...state.animate!, playing: false }
  }
  const groups = createModelEditorActions(current, () => ({}))
  const actions = groups.flatMap(group => group.actions)
  const camera = actions.find(action => action.id === 'model.camera.view')!
  const nested = resolveActionGroups(camera).flatMap(group => group.actions)
  const all = [...actions, ...nested]
  const toggle = (id: string) => all.find(action => action.id === id)!
  for (const id of [
    'model.tool.select',
    'model.camera.perspective',
    'model.camera.toggleProjection',
    'model.view.wireframe',
    'model.view.grid',
    'model.view.transformSpace',
    'model.toggleSnap',
    'model.animate.togglePlayback'
  ]) {
    expect(toggle(id).control).toBe('toggle')
    expect(toggle(id).active).toBeUndefined()
  }
  expect(resolveActionValue(toggle('model.tool.select').pressed, false)).toBe(true)
  expect(resolveActionValue(toggle('model.view.wireframe').pressed, true)).toBe(false)
  current.tool = 'move'
  current.snap = true
  current.viewport!.wireframe = true
  current.animate!.playing = true
  expect(resolveActionValue(toggle('model.tool.select').pressed, true)).toBe(false)
  expect(resolveActionValue(toggle('model.toggleSnap').pressed, false)).toBe(true)
  expect(resolveActionValue(toggle('model.view.wireframe').pressed, false)).toBe(true)
  expect(resolveActionValue(toggle('model.animate.togglePlayback').pressed, false)).toBe(true)
  expect(actions.find(action => action.id === 'model.addCube')?.control).toBeUndefined()
})
