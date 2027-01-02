import { WorkspaceMove } from '@salplabs/ide-core/workspace'
import { editorCatalog } from '../../../test/editors'
import { DiscardedEdits } from '~/workbench/resources/discardedEdits'
import { editorServices } from '../../../test/editorServices'
import { savesText } from '../../../test/savedFiles'
import { EditorGroupStore } from '~/workbench/tabs/editorGroups'
import { useWorkspace } from '../../../test/workspace'
import { createDocumentResource } from '~/workbench/resources/editorResources'
import {
  createServerEntityPreviewTab,
  createServerBlockPreviewTab
} from '~/features/serverPreview/serverPreviewContracts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createWorkspaceDocuments } from '../../../test/workspace'
import type { FileOpenerHost } from '~/files/fileOpeners'
import { TabHost } from '~/workbench/editor/tabHost'
import { EditorResourceRegistry } from '~/workbench/resources/editorResourceStore'
import { createEditorDefinitionRegistry } from '../../../test/editorRegistry'
import { createFileTab } from '~/workbench/tabs/editorTabs'
import type { DocumentResource } from '~/workbench/resources/editorResources'
import { resolveBedrockFileType } from '~/files/bedrockFileTypes'
import { createParticleEditTab, createParticlePreviewTab } from './particleContracts'
import { particleEditFileOpener } from './particleFileOpeners'
import {
  serverBlockFileOpener,
  serverEntityFileOpener
} from '~/features/serverPreview/serverPreviewFileOpeners'

vi.mock('~/files/bedrockFileTypes', () => ({
  resolveBedrockFileType: vi.fn(),
  bedrockFileType: () => null
}))
afterEach(() => vi.clearAllMocks())

describe('Particle source ownership', () => {
  it('shares source history and preview runtime, retaining the source across rename and old-path recreation', async () => {
    const writes: Array<[string, string]> = []
    const host = new TabHost(createEditorDefinitionRegistry(), {
      resources: new EditorResourceRegistry(
        editorServices({
          parseJsonc: JSON.parse,
          readExternalText: async () => '{}',
          saveText: savesText(async (path, source) => {
            writes.push([path, source])
          })
        })
      )
    })
    const editorTab = createParticleEditTab({ id: 'editor', path: 'RP/particles/a.json' })
    const previewTab = createParticlePreviewTab({ id: 'preview', path: editorTab.path })
    const textTab = createFileTab({ path: editorTab.path })
    const workspace = useWorkspace(undefined, { tabHost: host })
    for (const tab of [editorTab, previewTab, textTab]) workspace.groupStore.openTab(tab)
    const editor = host.acquire(editorTab)
    const preview = host.acquire(previewTab)
    const source = editor.resources[0] as DocumentResource
    await source.flush()
    expect(preview.resources[0]).toBe(source)
    expect(preview.resources[1]).toBe(editor.resources[1])
    const text = host.acquire(textTab)
    expect(text.resources[0]).toBe(source)
    await source.commit('{"edited":true}')
    expect(host.unsavedWork.lostPathsNow([editorTab.id])).toEqual([])
    // The preview shows the edit but can't save it.
    expect(host.unsavedWork.lostPathsNow([editorTab.id, textTab.id])).toEqual([editorTab.path])

    workspace.remapPath('RP/particles/a.json', 'RP/particles/renamed.json')
    const renamed = host.acquire(editorTab)
    expect(renamed.resources[0]).toBe(source)
    expect(source.sourcePaths).toEqual(['RP/particles/renamed.json'])
    expect(source.history.canUndo).toBe(true)
    const recreated = host.acquire(
      createParticleEditTab({ id: 'recreated', path: 'RP/particles/a.json' })
    )
    const recreatedSource = recreated.resources[0] as DocumentResource
    await recreatedSource.flush()
    expect(recreatedSource).not.toBe(source)
    await recreatedSource.commit('{"new":true}')
    await source.save()
    await recreatedSource.save()
    expect(writes).toEqual([
      ['RP/particles/renamed.json', '{"edited":true}'],
      ['RP/particles/a.json', '{"new":true}']
    ])
    expect(await source.undo()).toBe(true)
    expect(source.source.value).toBe('{}')
    await host.clear()
  })
})

const asyncOpeners = [
  [particleEditFileOpener, 'particle', 'RP/particles/a.json'],
  [serverEntityFileOpener, 'entity', 'BP/entities/a.json'],
  [serverBlockFileOpener, 'block', 'BP/blocks/a.json']
] as const

it.each(asyncOpeners)(
  '%s cannot place a tab after its classification outlives an activation',
  async (opener, fileType, path) => {
    for (const replacement of [
      'project',
      'activation',
      'cancel',
      'documents',
      'placement'
    ] as const) {
      let finish!: (value: string) => void
      vi.mocked(resolveBedrockFileType).mockImplementationOnce(
        () =>
          new Promise(resolve => {
            finish = resolve
          })
      )
      const documents = createWorkspaceDocuments()
      const original = { fs: {} }
      let project = original
      let current = true
      const openEditor = vi.spyOn(documents, 'openEditorTab')
      const host = {
        project: () => project,
        documents,
        showEditor: vi.fn(),
        placeEditor: vi.fn(),
        warn: vi.fn(),
        fail: vi.fn()
      }
      const pending = opener.open!(
        { path, intent: 'explicit', isCurrent: () => current },
        host as unknown as FileOpenerHost
      )
      await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
      if (replacement === 'project') project = { fs: {} }
      if (replacement === 'activation') await documents.dispose()
      if (replacement === 'cancel') current = false
      if (replacement === 'documents') host.documents = createWorkspaceDocuments()
      if (replacement === 'placement')
        host.placeEditor.mockImplementation(() => documents.startProject(null))
      finish(fileType)
      await pending
      if (replacement === 'placement') expect(host.placeEditor).toHaveBeenCalledOnce()
      else expect(host.placeEditor).not.toHaveBeenCalled()
      expect(openEditor).not.toHaveBeenCalled()
      expect(host.warn).not.toHaveBeenCalled()
      expect(host.fail).not.toHaveBeenCalled()
      await documents.dispose()
      if (host.documents !== documents) await host.documents.dispose()
    }
  }
)

describe('Particle and coordinate preview lifecycle', () => {
  it('reuses persistent Particle Studio tabs in the focused group', () => {
    const groups = new EditorGroupStore(editorCatalog().tabs)
    const first = groups.openTab(createParticleEditTab({ path: 'RP/particles/flame.json' })).tab
    const second = groups.openTab(createParticleEditTab({ path: 'RP/particles/flame.json' })).tab

    expect(second.id).toBe(first.id)
    expect(second.preview).toBe(false)
    expect(
      groups
        .listTabs()
        .filter(tab => tab.kind === 'particle-edit' && tab.path === 'RP/particles/flame.json')
    ).toHaveLength(1)
  })

  it('opens particle preview tabs and remaps their paths', () => {
    const groups = new EditorGroupStore(editorCatalog().tabs)
    const opened = groups.openTab(
      createParticlePreviewTab({ path: 'RP/particles/flame.json', preview: false })
    )
    expect(opened.tab.kind).toBe('particle-preview')
    expect(opened.tab.path).toBe('RP/particles/flame.json')
    expect(groups.referencesPath('RP/particles/flame.json')).toBe(true)

    groups.remapPath(new WorkspaceMove('RP/particles/flame.json', 'RP/particles/fire.json'))
    expect(groups.referencesPath('RP/particles/fire.json')).toBe(true)
    expect(groups.referencesPath('RP/particles/flame.json')).toBe(false)
  })

  it('replaces preview tabs when opening a server entity preview', () => {
    const groups = new EditorGroupStore(editorCatalog().tabs)
    const particle = groups.openTab(
      createParticlePreviewTab({ path: 'RP/particles/flame.json', preview: true })
    ).tab
    const opened = groups.openTab(
      createServerEntityPreviewTab({ path: 'BP/entities/cow.json', preview: true })
    )

    expect(opened.tab.kind).toBe('server-entity-preview')
    expect(opened.replaced).toEqual([particle])
    expect(groups.referencesPath('BP/entities/cow.json')).toBe(true)
    groups.remapPath(new WorkspaceMove('BP/entities/cow.json', 'BP/entities/horse.json'))
    expect(groups.referencesPath('BP/entities/horse.json')).toBe(true)
  })

  it('opens and remaps server block preview tabs', () => {
    const groups = new EditorGroupStore(editorCatalog().tabs)
    const opened = groups.openTab(
      createServerBlockPreviewTab({ path: 'BP/blocks/custom_block.json', preview: true })
    )

    expect(opened.tab.kind).toBe('server-block-preview')
    expect(groups.referencesPath('BP/blocks/custom_block.json')).toBe(true)
    groups.remapPath(new WorkspaceMove('BP/blocks/custom_block.json', 'BP/blocks/renamed.json'))
    expect(groups.referencesPath('BP/blocks/renamed.json')).toBe(true)
  })

  it('retires the shared particle source when its visual tab closes', () => {
    const workspace = useWorkspace()
    const particle = workspace.openEditorTab(
      createParticleEditTab({
        path: 'RP/particles/spark.json',
        preview: false
      })
    )
    const draft = workspace.openInBackground({
      path: 'RP/particles/spark.json',
      content: '{"particle_effect":{}}',
      dirty: true,
      preview: false
    })

    workspace.closeTab(particle.tab.id, new DiscardedEdits([draft]))
    expect(workspace.getResource('RP/particles/spark.json')).toBeUndefined()
  })

  it('does not expose shared source history from a read-only preview tab', async () => {
    const registry = createEditorDefinitionRegistry()
    registry.register({
      kind: 'particle-preview',
      createViewState: () => ({}),
      actionAdapter: {
        getState: () => null,
        writeState: () => undefined,
        createGroups: () => []
      },
      createSession: ({ resources }) => ({
        resources: [
          resources.acquire('document:json:RP/particles/demo.json', () =>
            createDocumentResource({
              identity: 'document:json:RP/particles/demo.json',
              initialSource: '{}',
              file: { path: 'RP/particles/demo.json' }
            })
          )
        ]
      })
    })
    const host = new TabHost(registry)
    const session = host.acquire(createParticlePreviewTab({ path: 'RP/particles/demo.json' }))
    const document = session.resources[0] as DocumentResource
    await document.commit('{"edited":true}')

    expect(document?.dirty.value).toBe(true)
    expect(session.history).toBeUndefined()
    await host.clear()
  })
})
