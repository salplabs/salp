import { editorCatalog } from '../../test/editors'
import { editorServices } from '../../test/editorServices'
import { savesText } from '../../test/savedFiles'
import { expect, it, vi } from 'vitest'
import { useIdeWorkspace } from '../../test/workspace'
import { TabHost } from '~/workbench/editor/tabHost'
import { createEditorDefinitionRegistry } from '../../test/editorRegistry'
import { createDialogueTab } from '~/features/dialogue/dialogueContracts'
import { createJsonFormTab } from '~/features/json-form/jsonFormContracts'
import { createFlowTab } from '~/features/flow/flowContracts'
import { createModelEditTab, createModelPreviewTab } from '~/features/model/modelContracts'
import { createParticleEditTab } from '~/features/particle/particleContracts'
import { createTextureTab } from '~/features/texture/textureContracts'

it.each([createDialogueTab, createJsonFormTab, createFlowTab])(
  'keeps shared dirty source history/save/close ownership before its editor loads',
  async createTab => {
    const host = new TabHost(editorCatalog())
    const workspace = useIdeWorkspace([], { tabHost: host })
    const text = workspace.open({ path: 'BP/shared.json', content: '{}', preview: false })
    const visual = workspace.openSourceEditor({ path: text.active.path, content: '{}' }, document =>
      createTab({ path: document.path, preview: true })
    )
    const resource = workspace.getResource(text.active.path)!
    await resource.commit('{"changed":true}', { allowInvalid: true })
    expect(host.get(visual.tab.id)).toBeUndefined()
    expect(host.isDirtyNow(text.tab.id)).toBe(true)
    expect(host.isDirtyNow(visual.tab.id)).toBe(true)
    expect(visual.tab.preview).toBe(false)
    expect(host.unsavedWork.lostPathsNow([text.tab.id])).toEqual([])
    expect(host.unsavedWork.lostPathsNow([visual.tab.id])).toEqual([])
    workspace.closeTab(text.tab.id)
    expect(workspace.getResource(text.active.path)).toBe(resource)
    expect(host.unsavedWork.lostPathsNow([visual.tab.id])).not.toEqual([])
    const saveText = vi.fn(async () => true)
    workspace.resources.bindServices(editorServices({ saveText: savesText(saveText) }))
    expect(await host.save(visual.tab.id)).toBe(true)
    expect(saveText).toHaveBeenCalledExactlyOnceWith(text.active.path, '{"changed":true}')
    expect(host.isDirtyNow(visual.tab.id)).toBe(false)
    await resource.commit('{"changed":2}', { allowInvalid: true })
    await resource.undo()
    await resource.flush()
    expect(resource.source.value).toBe('{"changed":true}')
    expect(host.get(visual.tab.id)).toBeUndefined()
    workspace.closeTab(visual.tab.id)
    expect(workspace.getResource(text.active.path)).toBeUndefined()
    await workspace.disposeActivation()
  }
)

it.each([createModelEditTab, createParticleEditTab])(
  'retains a dirty text source until its dormant resource editor closes',
  async createTab => {
    const host = new TabHost(createEditorDefinitionRegistry())
    const workspace = useIdeWorkspace([], { tabHost: host })
    const source = workspace.open({ path: 'RP/shared.json', content: '{}', preview: false })
    const studio = workspace.openEditorTab(createTab({ path: source.active.path, preview: false }))
    host.acquire(source.tab)
    const resource = workspace.getResource(source.active.path)!
    await resource.commit('{"changed":true}', { allowInvalid: true })
    expect(host.unsavedWork.lostPathsNow([source.tab.id])).toEqual([])
    await host.close(source.tab.id)
    workspace.closeTab(source.tab.id)
    expect(workspace.getResource(source.active.path)).toBe(resource)
    expect(resource.source.value).toBe('{"changed":true}')
    expect(host.isDirtyNow(studio.tab.id)).toBe(true)
    expect(host.unsavedWork.lostPathsNow([studio.tab.id])).not.toEqual([])
    workspace.resources.bindServices(editorServices({ saveText: savesText(async () => true) }))
    expect(await host.save(studio.tab.id)).toBe(true)
    await host.close(studio.tab.id)
    workspace.closeTab(studio.tab.id)
    expect(workspace.getResource(source.active.path)).toBeUndefined()
    expect(host.resources.list()).toEqual([])
    await workspace.disposeActivation()
  }
)

it.each(['model-edit', 'image'] as const)(
  'retains explicit secondary sources of a dormant %s tab',
  async kind => {
    const host = new TabHost(editorCatalog())
    const workspace = useIdeWorkspace([], { tabHost: host })
    const secondary = workspace.open({ path: 'RP/secondary.json', content: '{}', preview: false })
    const studio = workspace.openEditorTab(
      kind === 'model-edit'
        ? createModelEditTab({
            path: 'RP/model.json',
            animationPath: secondary.active.path,
            preview: false
          })
        : createTextureTab({
            path: 'RP/image.png',
            textureSetPath: secondary.active.path,
            preview: false
          })
    )
    const resource = workspace.getResource(secondary.active.path)!
    await resource.commit('{"secondary":true}', { allowInvalid: true })
    expect(host.isDirtyNow(studio.tab.id)).toBe(true)
    expect(host.unsavedWork.lostPathsNow([secondary.tab.id])).toEqual([])
    workspace.closeTab(secondary.tab.id)
    expect(workspace.getResource(secondary.active.path)).toBe(resource)
    expect(host.unsavedWork.lostPathsNow([studio.tab.id])).not.toEqual([])
    const saveText = vi.fn(async () => true)
    workspace.resources.bindServices(
      editorServices({
        saveText: savesText(saveText),
        readExternalText: async () => '{}'
      })
    )
    expect(await host.save(studio.tab.id)).toBe(true)
    expect(saveText).toHaveBeenCalledExactlyOnceWith(secondary.active.path, '{"secondary":true}')
    await resource.commit('{"secondary":2}', { allowInvalid: true })
    expect(await host.revert(studio.tab.id)).toBe(true)
    expect(resource.source.value).toBe('{}')
    expect(host.get(studio.tab.id)).toBeUndefined()
    workspace.closeTab(studio.tab.id)
    expect(workspace.getResource(secondary.active.path)).toBeUndefined()
    await workspace.disposeActivation()
  }
)

it('pins a cold studio against preview replacement when its shared source becomes dirty', async () => {
  const host = new TabHost(editorCatalog())
  const workspace = useIdeWorkspace([], { tabHost: host })
  const source = workspace.openInBackground({ path: 'RP/model.json', content: '{}' })
  const studio = workspace.openEditorTab(createModelEditTab({ path: source.path, preview: true }))
  const resource = workspace.getResource(source.path)!
  await resource.commit('{"changed":true}', { allowInvalid: true })
  workspace.open({ path: 'RP/other.json', content: '{}', preview: true })
  expect(workspace.tabs().some(tab => tab.id === studio.tab.id)).toBe(true)
  expect(studio.tab.preview).toBe(false)
  expect(workspace.getResource(source.path)).toBe(resource)
  expect(host.get(studio.tab.id)).toBeUndefined()
  await workspace.disposeActivation()
})

it('does not retire an independent dirty background source when a read-only preview closes', async () => {
  const workspace = useIdeWorkspace()
  const document = workspace.openInBackground({ path: 'RP/model.json', content: '{}' })
  const resource = workspace.getResource(document.path)!
  await resource.commit('{"changed":true}', { allowInvalid: true })
  const preview = workspace.openEditorTab(createModelPreviewTab({ path: document.path }))
  workspace.closeTab(preview.tab.id)
  expect(workspace.getResource(document.path)).toBe(resource)
  expect(resource.source.value).toBe('{"changed":true}')
  await workspace.disposeActivation()
})
