import { describe, expect, it, vi } from 'vitest'
import { createDialogueEditorActions, type DialogueEditorActionState } from './dialogueActions'
import { DIALOGUE_PANEL_DESCRIPTORS } from './dialoguePanels'
import type { EditorPaneHandle } from '~/workbench/editor/editorRegistry'

function state(overrides: Partial<DialogueEditorActionState> = {}): DialogueEditorActionState {
  return {
    panels: {
      sizes: {},
      collapsed: {},
      open: { scenes: true, preview: true, inspector: true },
      activeMobileTab: 'preview'
    },
    selectedSceneIndex: 0,
    sceneCount: 2,
    hasSelectedScene: true,
    ...overrides
  }
}

function actionsFor(overrides: Partial<DialogueEditorActionState> = {}) {
  const pane: EditorPaneHandle = {
    panels: { toggle: vi.fn() },
    capabilities: {
      dialogue: {
        addScene: vi.fn(),
        duplicateScene: vi.fn(),
        deleteScene: vi.fn()
      },
      assetLinks: { openSource: vi.fn() }
    }
  }
  const groups = createDialogueEditorActions(state(overrides), () => pane)
  return { pane, groups, actions: groups.flatMap(group => group.actions) }
}

describe('Dialogue Studio actions', () => {
  it('orders the mobile panels as scenes, editor, preview, then the scene map', () => {
    expect(
      [...DIALOGUE_PANEL_DESCRIPTORS]
        .sort((a, b) => (a.mobileOrder ?? 0) - (b.mobileOrder ?? 0))
        .map(panel => panel.id)
    ).toEqual(['scenes', 'inspector', 'preview', 'map'])
    expect(DIALOGUE_PANEL_DESCRIPTORS.find(panel => panel.id === 'scenes')).toMatchObject({
      placement: 'left'
    })
    expect(DIALOGUE_PANEL_DESCRIPTORS.find(panel => panel.id === 'inspector')).toMatchObject({
      placement: 'right'
    })
    expect(DIALOGUE_PANEL_DESCRIPTORS.find(panel => panel.id === 'preview')).toMatchObject({
      placement: 'center',
      action: false
    })
    expect(DIALOGUE_PANEL_DESCRIPTORS.find(panel => panel.id === 'map')).toMatchObject({
      placement: 'bottom'
    })
  })

  it('exposes local scene, source, and panel actions', () => {
    const { actions, groups } = actionsFor()

    expect(actions.map(action => action.id)).toEqual(
      expect.arrayContaining([
        'dialogue.scene.add',
        'dialogue.scene.duplicate',
        'dialogue.scene.delete',
        'dialogue.source.open'
      ])
    )
    expect(groups.some(group => group.id === 'dialogue.panels')).toBe(true)
    expect(actions.find(action => action.id === 'dialogue.panel.scenes')).toMatchObject({
      title: 'Scenes',
      icon: 'i-lucide-messages-square'
    })
    expect(actions.find(action => action.id === 'dialogue.panel.inspector')).toMatchObject({
      title: 'Scene Editor',
      icon: 'i-lucide-square-pen'
    })
  })

  it('routes local actions through the pane capabilities', () => {
    const { pane, groups } = actionsFor()
    const actions = groups.find(group => group.id === 'dialogue.editor')!.actions

    actions.find(action => action.id === 'dialogue.scene.add')?.run?.()
    actions.find(action => action.id === 'dialogue.scene.duplicate')?.run?.()
    actions.find(action => action.id === 'dialogue.scene.delete')?.run?.()
    actions.find(action => action.id === 'dialogue.source.open')?.run?.()

    expect(pane.capabilities?.dialogue?.addScene).toHaveBeenCalled()
    expect(pane.capabilities?.dialogue?.duplicateScene).toHaveBeenCalled()
    expect(pane.capabilities?.dialogue?.deleteScene).toHaveBeenCalled()
    expect(pane.capabilities?.assetLinks?.openSource).toHaveBeenCalled()
  })

  it('disables scene actions when there is no active scene', () => {
    const { actions } = actionsFor({ hasSelectedScene: false })

    const duplicate = actions.find(action => action.id === 'dialogue.scene.duplicate')!
    const remove = actions.find(action => action.id === 'dialogue.scene.delete')!

    expect(
      typeof duplicate.disabled === 'function' ? duplicate.disabled() : duplicate.disabled
    ).toBe(true)
    expect(typeof remove.disabled === 'function' ? remove.disabled() : remove.disabled).toBe(true)
  })
})
