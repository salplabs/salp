import { describe, expect, it, vi } from 'vitest'
import { resolveActionValue, flattenActionGroups } from '~/shell/actions/actions'
import { createTextureEditorActions, type TextureActionState } from './textureActions'
import { studioPanelDescriptors } from './studio/studioPanels'
import type { EditorPaneHandle } from '~/workbench/editor/editorRegistry'

describe('Texture Studio actions', () => {
  it('uses editor-specific tool icons and nests editing actions in the tab action bar', () => {
    const groups = createTextureEditorActions(
      {
        tool: 'pencil',
        hasSelection: false,
        clipboardReady: false
      },
      () => ({})
    )
    const tools = groups[0]!.actions
    expect(tools.map(action => [action.id, action.defaultKeybind?.key])).toEqual([
      ['texture.tool.pencil', 'b'],
      ['texture.tool.eraser', 'e'],
      ['texture.tool.bucket', 'g'],
      ['texture.tool.gradient', 'g'],
      ['texture.tool.pick', 'i'],
      ['texture.tool.line', 'l'],
      ['texture.tool.rectangle', 'u'],
      ['texture.tool.ellipse', 'o'],
      ['texture.tool.marquee', 'm'],
      ['texture.tool.lasso', 'q'],
      ['texture.tool.wand', 'w'],
      ['texture.tool.move', 'v']
    ])
    const filters = groups[1]!.actions.find(action => action.id === 'texture.colorFilters')!
    const filterGroup =
      typeof filters.submenu === 'function' ? filters.submenu()[0] : filters.submenu?.[0]
    expect(
      filterGroup?.actions.map(action => ('type' in action ? action.type : action.id))
    ).toEqual([
      'texture.adjustHue',
      'texture.adjustSaturation',
      'texture.adjustBrightness',
      'texture.adjustContrast'
    ])
    expect(groups[1]!.actions.find(action => action.id === 'texture.resizeCanvas')?.title).toBe(
      'Resize canvas…'
    )
    expect(groups[2]!.placement).toBe('end')
    expect(groups[2]!.actions.map(action => action.id)).toEqual([
      'texture.panel.colors',
      'texture.panel.material',
      'texture.panel.frames'
    ])
  })

  it('offers the TGA layer views only for TGA textures', () => {
    const setTgaView = vi.fn()
    const image = { capabilities: { texture: { setTgaView } } } as unknown as EditorPaneHandle
    const actions = (tgaView: 'normal' | null) =>
      flattenActionGroups(
        createTextureEditorActions(
          { tool: 'pencil', hasSelection: false, clipboardReady: false, tgaView },
          () => image
        )
      ).filter(action => action.id.startsWith('texture.tgaView.'))
    expect(actions(null)).toEqual([])
    const views = actions('normal')
    expect(views.map(action => action.id)).toEqual([
      'texture.tgaView.all',
      'texture.tgaView.normal',
      'texture.tgaView.colorable'
    ])
    expect(
      views.map(action => action.control === 'toggle' && resolveActionValue(action.pressed, false))
    ).toEqual([false, true, false])
    void views[2]!.run?.()
    expect(setTgaView).toHaveBeenCalledWith('colorable')
  })

  it('offers the biome tint panel only where a tint applies', () => {
    const ids = (hasBiomeTint: boolean) =>
      studioPanelDescriptors({ canAnimate: true, hasTextureSet: false, hasBiomeTint }).map(
        panel => panel.id
      )
    expect(ids(false)).toEqual(['canvas', 'colors', 'material', 'frames'])
    expect(ids(true)).toEqual(['canvas', 'colors', 'material', 'frames', 'biomeTint'])
    const material = (hasTextureSet: boolean) =>
      studioPanelDescriptors({ canAnimate: false, hasTextureSet, hasBiomeTint: false }).find(
        panel => panel.id === 'material'
      )!
    expect([material(false).empty, material(false).defaultOpen]).toEqual([true, false])
    expect([material(true).empty, material(true).defaultOpen]).toEqual([false, true])
    const groups = createTextureEditorActions(
      { tool: 'pencil', hasSelection: false, clipboardReady: false, hasBiomeTint: true },
      () => ({})
    )
    expect(groups[2]!.actions.map(action => action.id)).toContain('texture.panel.biomeTint')
  })

  it('resolves texture capabilities when an action runs', () => {
    const image: EditorPaneHandle = {}
    const groups = createTextureEditorActions(
      {
        tool: 'pencil',
        hasSelection: false,
        clipboardReady: false
      },
      () => image
    )
    const setTool = vi.fn()
    const openAdjustmentDialog = vi.fn()
    const openResizeCanvasDialog = vi.fn()
    image.capabilities = { texture: { setTool, openAdjustmentDialog, openResizeCanvasDialog } }

    groups[0]!.actions.find(action => action.id === 'texture.tool.eraser')!.run?.()
    groups[0]!.actions.find(action => action.id === 'texture.tool.pencil')!.run?.()

    expect(setTool.mock.calls).toEqual([['eraser'], ['pencil']])
    const filters = groups[1]!.actions.find(action => action.id === 'texture.colorFilters')!
    const filterGroup =
      typeof filters.submenu === 'function' ? filters.submenu()[0] : filters.submenu?.[0]
    const brightness =
      filterGroup && 'actions' in filterGroup
        ? filterGroup.actions.find(
            action => !('type' in action) && action.id === 'texture.adjustBrightness'
          )
        : undefined
    if (brightness && !('type' in brightness)) brightness.run?.()
    groups[1]!.actions.find(action => action.id === 'texture.resizeCanvas')!.run?.()
    expect(openAdjustmentDialog).toHaveBeenCalledWith('brightness')
    expect(openResizeCanvasDialog).toHaveBeenCalledOnce()
  })
})

it('publishes retained tool and preview choices through explicit toggle state', () => {
  const state: TextureActionState = {
    tool: 'pencil',
    hasSelection: false,
    clipboardReady: false,
    showGrid: true,
    tilePreview: false
  }
  const setTool = vi.fn((tool: TextureActionState['tool']) => {
    state.tool = tool
  })
  const toggleGrid = vi.fn(() => {
    state.showGrid = !state.showGrid
  })
  const toggleTilePreview = vi.fn(() => {
    state.tilePreview = !state.tilePreview
  })
  const actions = flattenActionGroups(
    createTextureEditorActions(state, () => ({
      capabilities: { texture: { setTool, toggleGrid, toggleTilePreview } }
    }))
  )
  const tool = actions.find(action => action.id === 'texture.tool.eraser')!
  const grid = actions.find(action => action.id === 'texture.toggleGrid')!
  const tiled = actions.find(action => action.id === 'texture.toggleTilePreview')!
  expect([tool.control, grid.control, tiled.control]).toEqual(['toggle', 'toggle', 'toggle'])
  expect(resolveActionValue(tool.pressed, true)).toBe(false)
  expect(resolveActionValue(grid.pressed, false)).toBe(true)
  expect(resolveActionValue(tiled.pressed, true)).toBe(false)
  tool.run?.()
  grid.run?.()
  tiled.run?.()
  expect(resolveActionValue(tool.pressed, false)).toBe(true)
  expect(resolveActionValue(grid.pressed, true)).toBe(false)
  expect(resolveActionValue(tiled.pressed, false)).toBe(true)
  expect(setTool).toHaveBeenCalledOnce()
  expect(toggleGrid).toHaveBeenCalledOnce()
  expect(toggleTilePreview).toHaveBeenCalledOnce()
})

describe('Texture Studio image actions', () => {
  it('keeps every image action next to the studio panels', () => {
    const groups = createTextureEditorActions(
      { tool: 'pencil', hasSelection: true, clipboardReady: true, hasAnimation: true },
      () => ({})
    )
    const ids = flattenActionGroups(groups).map(action => action.id)
    for (const id of [
      'texture.colorFilters',
      'texture.resizeCanvas',
      'texture.copy',
      'texture.paste',
      'texture.flipHorizontal',
      'texture.rotateClockwise',
      'texture.panel.colors',
      'texture.panel.frames',
      'texture.panel.material'
    ])
      expect(ids).toContain(id)
  })
})
