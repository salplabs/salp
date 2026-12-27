import { describe, expect, it, vi } from 'vitest'
import { createVoxelStudioActions } from './studioActions'
import { resolveActionGroups, resolveActionValue } from '~/workbench/editor/editorActions'
import { voxelStudioPanelState } from './studioPanels'

describe('voxel studio actions', () => {
  it('exposes tools with focus-scoped, rebindable keys and live state', () => {
    let tool = 'pencil'
    const pane = {
      capabilities: {
        voxel: {
          tool: () => tool,
          setTool: vi.fn((next: string) => {
            tool = next
          }),
          editable: () => true,
          focusViewport: vi.fn()
        }
      }
    }
    const groups = createVoxelStudioActions(
      'structure',
      { panels: voxelStudioPanelState(), tool: 'pencil', editable: true },
      pane as never
    )
    const tools = groups.find(group => group.id === 'structure.tools')!.actions
    const select = tools.find(action => action.id === 'structure.tool.select')!
    expect(select.defaultKeybind).toEqual({ key: 'm' })
    expect(select.requiresEditorFocus).toBe(true)
    expect(select.keybindId).toBe('voxel.tool.select')
    void select.run?.()
    expect(pane.capabilities.voxel.setTool).toHaveBeenCalledWith('select')
    expect((select.pressed as () => boolean)()).toBe(true)
  })

  it('keeps framing and the inspector at the end of the bar', () => {
    const groups = createVoxelStudioActions('world', null, null)
    expect(groups.map(group => group.placement ?? 'start')).toEqual(['start', 'end', 'end'])
    const camera = groups[1]!.actions
    expect(camera.find(action => action.id === 'world.frame')?.defaultKeybind).toEqual({ key: 'h' })
    expect(camera.find(action => action.id === 'world.frameSelection')?.defaultKeybind).toEqual({
      key: 'f'
    })
  })
})

it('keeps voxel tool, camera, grid and layer toggles bound to the live pane state', () => {
  let grid = true
  let layer = 'primary'
  let view = 'perspective'
  const groups = createVoxelStudioActions(
    'structure',
    { panels: voxelStudioPanelState(), tool: 'select', editable: true },
    {
      capabilities: { voxel: { grid: () => grid, layer: () => layer, view: () => view } }
    } as never
  )
  const actions = groups.flatMap(group => group.actions)
  const camera = actions.find(action => action.id === 'structure.view')!
  const top = resolveActionGroups(camera)
    .flatMap(group => group.actions)
    .find(action => action.id === 'structure.view.top')!
  const gridAction = actions.find(action => action.id === 'structure.grid')!
  const water = actions.find(action => action.id === 'structure.layer.secondary')!
  for (const action of [top, gridAction, water]) {
    expect(action.control).toBe('toggle')
    expect(action.active).toBeUndefined()
  }
  expect(resolveActionValue(top.pressed, true)).toBe(false)
  expect(resolveActionValue(gridAction.pressed, false)).toBe(true)
  expect(resolveActionValue(water.pressed, true)).toBe(false)
  view = 'top'
  layer = 'secondary'
  grid = false
  expect(resolveActionValue(top.pressed, false)).toBe(true)
  expect(resolveActionValue(gridAction.pressed, true)).toBe(false)
  expect(resolveActionValue(water.pressed, false)).toBe(true)
  expect(actions.find(action => action.id === 'structure.frame')?.control).toBeUndefined()
})
