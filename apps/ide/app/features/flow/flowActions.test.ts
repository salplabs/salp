import { describe, expect, it, vi } from 'vitest'
import { createFlowActionGroups } from '~/features/flow/flowActions'
import { flattenActionGroups, resolveActionValue } from '~/workbench/editor/editorActions'
import type { FlowEditorCapabilities } from './flowContracts'

function actionsOf(target: Partial<FlowEditorCapabilities>) {
  const actions = flattenActionGroups(createFlowActionGroups(target as FlowEditorCapabilities))
  return (id: string) => actions.find(action => action.id === id)!
}

describe('Flow actions', () => {
  it('hands commands to the open editor', () => {
    const [find, nudge, add, align] = [vi.fn(), vi.fn(), vi.fn(), vi.fn()]
    const action = actionsOf({ find, nudge, add, align })
    for (const id of [
      'flow.search',
      'flow.nudgeRightLarge',
      'flow.quickAdd',
      'flow.distributeVertical'
    ])
      void action(id).run?.()

    expect(find).toHaveBeenCalledOnce()
    expect(nudge).toHaveBeenCalledWith(10, 0)
    expect(add).toHaveBeenCalledOnce()
    expect(align).toHaveBeenCalledWith('distribute-vertical')
    expect(action('flow.search')).toMatchObject({
      defaultKeybind: { key: 'f', primary: true },
      requiresEditorFocus: true,
      surfaces: { tabBar: false }
    })
  })

  it('disables what the selection or a read-only file cannot do', () => {
    const no = () => false
    const action = actionsOf({ canEdit: no, canDelete: no, canAlign: no, hasSelection: no })
    for (const id of [
      'flow.addGroup',
      'flow.addEvent',
      'flow.quickAdd',
      'flow.delete',
      'flow.duplicate',
      'flow.copy',
      'flow.paste',
      'flow.collapse',
      'flow.distributeVertical'
    ])
      expect(resolveActionValue(action(id).disabled, false), id).toBe(true)
  })

  it('shows the live state of snapping and the minimap', () => {
    let isSnapping = false
    let hasMinimap = true
    const action = actionsOf({
      isSnapping: () => isSnapping,
      hasMinimap: () => hasMinimap,
      toggleSnapping: () => void (isSnapping = !isSnapping),
      toggleMinimap: () => void (hasMinimap = !hasMinimap)
    })
    const pressed = (id: string) => resolveActionValue(action(id).pressed, false)
    expect([pressed('flow.snap'), pressed('flow.minimap')]).toEqual([false, true])
    void action('flow.snap').run?.()
    void action('flow.minimap').run?.()
    expect([pressed('flow.snap'), pressed('flow.minimap')]).toEqual([true, false])
  })
})
