import { TabHost } from '~/workbench/editor/tabHost'
import { createEditorDefinitionRegistry } from '../../../test/editorRegistry'
import { WorkspaceSources } from '@salplabs/ide-core/workspace'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTextureHostContext, createTextureTab, reuseTextureTab } from './textureContracts'
import { EditorGroupStore } from '~/workbench/editor/ideGroups'
import { useIdeWorkspace } from '~/workbench/editor/useIdeWorkspace'
import type { ImageEditContext } from '~/shared/preview/previewContext'
import { textureActionAdapter } from './textureActionAdapter'
import { flattenActionGroups } from '~/workbench/editor/editorActions'

const input = {
  path: 'RP/images/stone.png',
  mime: 'image/png',
  objectUrl: 'blob:stone',
  preview: false
}
afterEach(() => vi.restoreAllMocks())

describe('Texture feature tab ownership', () => {
  it('recreates an image session when its texture-set association changes', () => {
    const host = new TabHost({ registry: createEditorDefinitionRegistry() })
    const plain = createTextureTab({
      id: 'image-context',
      path: 'RP/textures/blocks/stone.png',
      objectUrl: 'blob:stone',
      mime: 'image/png'
    })
    const withSet = createTextureTab({
      ...plain,
      textureSetPath: 'RP/textures/blocks/stone.texture_set.json'
    })

    expect(host.acquire(withSet)).not.toBe(host.acquire(plain))
  })

  it.each([
    [
      'RP/sets/stone.texture_set.json',
      'RP/sets/renamed.texture_set.json',
      'RP/sets/renamed.texture_set.json'
    ],
    ['RP/sets', 'RP/materials', 'RP/materials/stone.texture_set.json']
  ])('renames a secondary source independently of the image: %s', (from, to, expected) => {
    const groups = new EditorGroupStore()
    const tab = groups.openEditorInFocused(
      createTextureTab({ ...input, textureSetPath: 'RP/sets/stone.texture_set.json' })
    ).tab
    const originalIdentity = tab.lifecycle!.identity(tab)
    groups.remapPath(from, to)
    expect(tab.path).toBe(input.path)
    expect(tab.textureSetPath).toBe(expected)
    expect(tab.lifecycle!.identity(tab)).not.toBe(originalIdentity)
    expect(groups.referencesPath(input.path)).toBe(true)
    expect(groups.closeTab(tab.id)?.tab.id).toBe(tab.id)
  })

  it('reuses the image URL while changing or explicitly clearing its composite association', () => {
    const groups = new EditorGroupStore()
    const first = groups.openEditorInFocused(createTextureTab(input)).tab
    const associated = {
      ...input,
      objectUrl: 'blob:unused',
      textureSetPath: 'RP/sets/stone.texture_set.json'
    }
    const reused = groups.openEditorInFocused(createTextureTab(associated), tab =>
      reuseTextureTab(tab, associated)
    ).tab
    expect(reused.id).toBe(first.id)
    expect(reused.textureSetPath).toBe(associated.textureSetPath)
    expect(reused.objectUrl).toBe(input.objectUrl)
    groups.openEditorInFocused(createTextureTab(input), tab => reuseTextureTab(tab, input))
    expect(reused.textureSetPath).toBe(associated.textureSetPath)
    reuseTextureTab(reused, { ...input, textureSetPath: null })
    expect(reused.textureSetPath).toBeUndefined()
  })

  it('keeps shared image URLs alive until the last spread-cloned view closes', () => {
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
    const workspace = useIdeWorkspace()
    const first = workspace.openEditorTab(createTextureTab(input)).tab
    workspace.createGroupBeside(workspace.focusedGroupId(), 'after')
    const second = workspace.openEditorTab({ ...first, id: 'second-image-view' }).tab
    expect(second.lifecycle).toBe(first.lifecycle)
    workspace.closeTab(first.id)
    expect(revoke).not.toHaveBeenCalled()
    workspace.closeTab(second.id)
    expect(revoke).toHaveBeenCalledExactlyOnceWith(input.objectUrl)
  })

  it('releases replaced previews and updates all open image views through feature callbacks', () => {
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
    const workspace = useIdeWorkspace()
    workspace.openEditorTab(createTextureTab({ ...input, preview: true }))
    const next = workspace.openEditorTab(
      createTextureTab({ ...input, path: 'other.png', objectUrl: 'blob:other', preview: true })
    ).tab
    expect(revoke).toHaveBeenCalledWith(input.objectUrl)
    expect(workspace.updateMediaObjectUrl('other.png', 'blob:updated')).toBe(true)
    expect(next.objectUrl).toBe('blob:updated')
    expect(revoke).toHaveBeenCalledWith('blob:other')
    workspace.groupStore.clear()
    expect(revoke).toHaveBeenCalledWith('blob:updated')
  })

  it.each(['project switch', 'same project activation reset'])(
    'drops preview and setup callbacks after %s',
    change => {
      const updatePreview = vi.fn()
      const requestSetup = vi.fn()
      const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined)
      let project = {}
      const controller = { sources: new WorkspaceSources() }
      const context = createTextureHostContext(
        { readBytes: vi.fn() } as unknown as ImageEditContext,
        { updatePreview, requestSetup },
        { project: () => project, controller: () => controller }
      )
      const setup = { path: input.path, kind: 'texture-set' as const, width: 16, height: 16 }
      context.actions!.requestSetup(setup)
      expect(requestSetup).toHaveBeenCalledExactlyOnceWith(setup)
      if (change === 'project switch') project = {}
      else {
        controller.sources.dispose()
        controller.sources = new WorkspaceSources()
      }
      context.actions!.requestSetup(setup)
      context.actions!.updatePreview({ path: input.path, objectUrl: 'blob:stale' })
      expect(requestSetup).toHaveBeenCalledOnce()
      expect(updatePreview).not.toHaveBeenCalled()
      expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:stale')
    }
  )

  it('owns complete settings actions and gates every runtime action on editor focus', () => {
    const settings = flattenActionGroups(textureActionAdapter.createSettingsGroups!())
    expect(settings.map(action => action.id)).toEqual(
      expect.arrayContaining(['texture.tool.pencil', 'texture.copy', 'texture.deleteSelection'])
    )
    expect(settings.every(action => action.run === undefined)).toBe(true)
    const runtime = flattenActionGroups(
      textureActionAdapter.createGroups({ pane: {} } as never, textureActionAdapter.getState({}))
    )
    expect(runtime.length).toBeGreaterThan(0)
    expect(runtime.every(action => action.requiresEditorFocus)).toBe(true)
  })
})
