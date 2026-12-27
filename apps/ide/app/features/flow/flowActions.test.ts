import { describe, expect, it, vi } from 'vitest'
import { createFlowActionGroups } from '~/features/flow/flowActions'
import { resolveActionValue, flattenActionGroups } from '~/workbench/editor/editorActions'

describe('Flow actions', () => {
  it('routes power-user commands through editor capabilities', () => {
    const focusSearch = vi.fn()
    const nudgeSelection = vi.fn()
    const groups = createFlowActionGroups({ focusSearch, nudgeSelection })
    const actions = flattenActionGroups(groups)

    actions.find(action => action.id === 'flow.search')?.run?.()
    actions.find(action => action.id === 'flow.nudgeRightLarge')?.run?.()

    expect(focusSearch).toHaveBeenCalledOnce()
    expect(nudgeSelection).toHaveBeenCalledWith(10, 0)
    expect(actions.find(action => action.id === 'flow.search')).toMatchObject({
      defaultKeybind: { key: 'f', primary: true },
      requiresEditorFocus: true,
      surfaces: { tabBar: false }
    })
  })

  it('disables edits when the current Flow selection cannot perform them', () => {
    const groups = createFlowActionGroups({
      canEdit: () => false,
      canDeleteSelection: () => false,
      canDuplicateSelection: () => false,
      canCopySelection: () => false,
      canPasteClipboard: () => false,
      canToggleSelectionCollapsed: () => false
    })
    const actions = flattenActionGroups(groups)
    const disabled = (id: string) => {
      const value = actions.find(action => action.id === id)?.disabled
      return typeof value === 'function' ? value() : value
    }

    expect(disabled('flow.addGroup')).toBe(true)
    expect(disabled('flow.delete')).toBe(true)
    expect(disabled('flow.duplicate')).toBe(true)
    expect(disabled('flow.copy')).toBe(true)
    expect(disabled('flow.paste')).toBe(true)
    expect(disabled('flow.collapse')).toBe(true)
    expect(disabled('flow.quickAdd')).toBe(true)
    expect(disabled('flow.addEvent')).toBe(true)
  })

  it('routes quick add, snapping and alignment through capabilities', () => {
    const quickAdd = vi.fn()
    const toggleSnapToGrid = vi.fn()
    const alignSelection = vi.fn()
    const actions = flattenActionGroups(
      createFlowActionGroups({
        quickAdd,
        toggleSnapToGrid,
        alignSelection,
        canAlignSelection: () => true
      })
    )
    actions.find(action => action.id === 'flow.quickAdd')?.run?.()
    actions.find(action => action.id === 'flow.snap')?.run?.()
    actions.find(action => action.id === 'flow.distributeVertical')?.run?.()

    expect(quickAdd).toHaveBeenCalledOnce()
    expect(toggleSnapToGrid).toHaveBeenCalledOnce()
    expect(alignSelection).toHaveBeenCalledWith('distribute-vertical')
    expect(actions.find(action => action.id === 'flow.quickAdd')?.defaultKeybind).toEqual({
      key: 'a',
      shift: true
    })
  })
})

it('publishes live snap and minimap state as explicit toggle controls', () => {
  let snap = false
  let minimap = true
  const actions = flattenActionGroups(
    createFlowActionGroups({
      snapToGrid: () => snap,
      minimapVisible: () => minimap,
      toggleSnapToGrid: () => {
        snap = !snap
      },
      toggleMinimap: () => {
        minimap = !minimap
      }
    })
  )
  const snapAction = actions.find(action => action.id === 'flow.snap')!
  const minimapAction = actions.find(action => action.id === 'flow.minimap')!
  expect(snapAction.control).toBe('toggle')
  expect(minimapAction.control).toBe('toggle')
  expect(resolveActionValue(snapAction.pressed, false)).toBe(false)
  expect(resolveActionValue(minimapAction.pressed, false)).toBe(true)
  snapAction.run?.()
  minimapAction.run?.()
  expect(resolveActionValue(snapAction.pressed, false)).toBe(true)
  expect(resolveActionValue(minimapAction.pressed, true)).toBe(false)
})
