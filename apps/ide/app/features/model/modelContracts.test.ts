import { WorkspaceMove } from '@salplabs/ide-core/workspace'
import { editorCatalog } from '../../../test/editors'
import { DiscardedEdits } from '~/workbench/resources/discardedEdits'
import { describe, expect, it } from 'vitest'
import { createModelEditTab, createModelPreviewTab, reuseModelEditTab } from './modelContracts'
import { useIdeWorkspace } from '../../../test/workspace'
import { EditorGroupStore } from '~/workbench/tabs/ideGroups'
import { TabHost } from '~/workbench/editor/tabHost'
import { createEditorDefinitionRegistry } from '../../../test/editorRegistry'

describe('Model feature tab ownership', () => {
  it('materializes a background document without replacing the active visual tab', () => {
    const workspace = useIdeWorkspace()
    const model = workspace.openEditorTab(
      createModelEditTab({
        path: 'RP/models/entity/test.geo.json',
        preview: false
      })
    )
    const modelTabId = model.tab.id
    const groupId = workspace.snapshot().focusedGroupId

    workspace.openInBackground({
      path: 'RP/models/entity/test.geo.json',
      content: '{"minecraft:geometry":[]}',
      dirty: true,
      preview: false
    })

    expect(workspace.groupStore.getActiveTab(groupId)?.id).toBe(modelTabId)
    expect(workspace.groupStore.getActiveTab(groupId)?.kind).toBe('model-edit')
    expect(workspace.snapshot().tabs).toHaveLength(1)
    expect(workspace.getResource('RP/models/entity/test.geo.json')?.snapshot().dirty).toBe(true)
  })

  it('retires background documents when the last model-edit tab for a path closes', () => {
    const workspace = useIdeWorkspace()
    const model = workspace.openEditorTab(
      createModelEditTab({
        path: 'RP/models/entity/test.geo.json',
        preview: false
      })
    )
    const document = workspace.openInBackground({
      path: 'RP/models/entity/test.geo.json',
      content: '{"minecraft:geometry":[]}',
      dirty: true,
      preview: false
    })

    workspace.closeTab(model.tab.id, new DiscardedEdits([document]))
    expect(workspace.getResource('RP/models/entity/test.geo.json')).toBeUndefined()
    expect(workspace.resources.documents()).toHaveLength(0)
  })

  it('keeps a shared document when a file tab still references the path after model-edit closes', () => {
    const workspace = useIdeWorkspace()
    workspace.open({
      path: 'RP/models/entity/test.geo.json',
      content: '{"minecraft:geometry":[]}',
      preview: false
    })
    const model = workspace.openEditorTab(
      createModelEditTab({
        path: 'RP/models/entity/test.geo.json',
        preview: false
      })
    )
    expect(workspace.resources.documents()).toHaveLength(1)

    workspace.closeTab(model.tab.id)
    expect(workspace.getResource('RP/models/entity/test.geo.json')?.source.value).toBe(
      '{"minecraft:geometry":[]}'
    )
    expect(workspace.snapshot().tabs.some(tab => tab.kind === 'file')).toBe(true)
  })
  it('remaps a model edit tab’s linked animation path independently', () => {
    const groups = new EditorGroupStore(editorCatalog().tabs)
    const opened = groups.openTab(
      createModelEditTab({
        path: 'RP/models/cow.geo.json',
        preview: false,
        animationPath: 'RP/animations/cow.animation.json'
      })
    )

    groups.remapPath(new WorkspaceMove('RP/animations', 'RP/anim'))
    expect(opened.tab.animationPath).toBe('RP/anim/cow.animation.json')

    groups.remapPath(new WorkspaceMove('RP/models/cow.geo.json', 'RP/models/horse.geo.json'))
    expect(opened.tab.path).toBe('RP/models/horse.geo.json')
  })

  it('reports the active authored member independently of the composite model owner', () => {
    const tab = createModelEditTab({
      path: 'RP/entity/cow.json',
      animationPath: 'RP/animations/shared.json'
    })
    expect(editorCatalog().tabs.tabGroupMemberPath(tab)).toBe('RP/animations/shared.json')
    expect(editorCatalog().tabs.tabSourcePaths(tab)).toEqual([
      'RP/entity/cow.json',
      'RP/animations/shared.json'
    ])
    reuseModelEditTab(tab, { path: tab.path, animationPath: null })
    expect(editorCatalog().tabs.tabGroupMemberPath(tab)).toBe('RP/entity/cow.json')
  })

  it('reopens animation mode while preserving omitted associations and clearing explicit null', () => {
    const workspace = useIdeWorkspace()
    const input = {
      path: 'RP/models/cow.geo.json',
      animationPath: 'RP/animations/cow.json',
      initialTool: 'animate' as const
    }
    const first = workspace.openEditorTab(createModelEditTab(input)).tab
    workspace.openEditorTab(createModelEditTab(input), tab => reuseModelEditTab(tab, input))
    expect(first.animateLaunchId).toBe(2)
    reuseModelEditTab(first, { path: input.path })
    expect(first.animationPath).toBe(input.animationPath)
    reuseModelEditTab(first, { path: input.path, animationPath: null, initialTool: null })
    expect(first.animationPath).toBeNull()
    expect(first.initialTool).toBeNull()
    expect(first.animateLaunchId).toBe(2)
  })

  it('owns preview identity and recreates edit sessions when the explicit animation association changes', () => {
    const host = new TabHost(createEditorDefinitionRegistry())
    const tab = createModelEditTab({ path: 'RP/models/cow.geo.json' })
    const first = host.acquire(tab)
    tab.animationPath = 'RP/animations/cow.json'
    expect(host.acquire(tab)).not.toBe(first)
    const preview = createModelPreviewTab({ path: 'RP/entity/cow.json', seedIdentifier: 'cow' })
    expect(editorCatalog().tabs.editsFiles(preview)).toBe(false)
    expect(editorCatalog().tabs.isReloadableTab(preview)).toBe(true)
    expect(editorCatalog().tabs.tabIdentity({ ...preview, seedIdentifier: 'pig' })).not.toBe(
      editorCatalog().tabs.tabIdentity(preview)
    )
  })
})
