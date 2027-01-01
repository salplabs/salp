import { TabHost } from '~/workbench/editor/tabHost'
import { createEditorDefinitionRegistry } from '../../../test/editorRegistry'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTextureHostContext, createTextureTab, reuseTextureTab } from './textureContracts'
import { EditorGroupStore } from '~/workbench/editor/ideGroups'
import { tabIdentity } from '~/workbench/editor/tabs'
import type { ImageEditContext } from '~/shared/preview/previewContext'
import { textureActionAdapter } from './textureActionAdapter'
import { flattenActionGroups } from '~/workbench/editor/editorActions'

const input = {
  path: 'RP/images/stone.png',
  preview: false
}
afterEach(() => vi.restoreAllMocks())

describe('Texture feature tab ownership', () => {
  it('recreates an image session when its texture-set association changes', () => {
    const host = new TabHost({ registry: createEditorDefinitionRegistry() })
    const plain = createTextureTab({
      id: 'image-context',
      path: 'RP/textures/blocks/stone.png'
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
    const originalIdentity = tabIdentity(tab)
    groups.remapPath(from, to)
    expect(tab.path).toBe(input.path)
    expect(tab.textureSetPath).toBe(expected)
    expect(tabIdentity(tab)).not.toBe(originalIdentity)
    expect(groups.referencesPath(input.path)).toBe(true)
    expect(groups.closeTab(tab.id)?.id).toBe(tab.id)
  })

  it('changes or explicitly clears the texture set of an open image', () => {
    const groups = new EditorGroupStore()
    const first = groups.openEditorInFocused(createTextureTab(input)).tab
    const associated = {
      ...input,
      textureSetPath: 'RP/sets/stone.texture_set.json'
    }
    const reused = groups.openEditorInFocused(createTextureTab(associated), tab =>
      reuseTextureTab(tab, associated)
    ).tab
    expect(reused.id).toBe(first.id)
    expect(reused.textureSetPath).toBe(associated.textureSetPath)
    groups.openEditorInFocused(createTextureTab(input), tab => reuseTextureTab(tab, input))
    expect(reused.textureSetPath).toBe(associated.textureSetPath)
    reuseTextureTab(reused, { ...input, textureSetPath: null })
    expect(reused.textureSetPath).toBeUndefined()
  })

  it('drops setup requests after its project closed', () => {
    const requestSetup = vi.fn()
    let isCurrent = true
    const context = createTextureHostContext(
      { readBytes: vi.fn() } as unknown as ImageEditContext,
      { requestSetup },
      () => isCurrent
    )
    const setup = { path: input.path, width: 16, height: 16 }
    context.actions!.requestSetup(setup)
    expect(requestSetup).toHaveBeenCalledExactlyOnceWith(setup)
    isCurrent = false
    context.actions!.requestSetup(setup)
    expect(requestSetup).toHaveBeenCalledOnce()
  })

  it('owns complete settings actions and gates every runtime action on editor focus', () => {
    const settings = flattenActionGroups(textureActionAdapter.createSettingsGroups!())
    expect(settings.map(action => action.id)).toEqual(
      expect.arrayContaining(['texture.tool.pencil', 'texture.copy', 'texture.deleteSelection'])
    )
    expect(settings.every(action => action.run === undefined)).toBe(true)
    const runtime = flattenActionGroups(
      textureActionAdapter.createGroups(
        { pane: () => ({}) } as never,
        textureActionAdapter.getState({})
      )
    )
    expect(runtime.length).toBeGreaterThan(0)
    expect(runtime.every(action => action.requiresEditorFocus)).toBe(true)
  })
})
