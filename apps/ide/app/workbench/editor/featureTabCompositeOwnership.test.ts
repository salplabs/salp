import { editorCatalog } from '../../../test/editors'
import { editorServices } from '../../../test/editorServices'
import { savesText } from '../../../test/savedFiles'
import { whenSettled } from '~/shared/settled'
import { createMemo, setContext } from '@solidjs/signals'

import { mountOwner } from '../../../test/owner'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { FeatureGroup } from '@salplabs/ide-runtime/protocol'
import { animationEditorDataPath } from './studioFiles'
import { createEditorDefinitionRegistry } from '../../../test/editorRegistry'
import { createModelEditTab, createModelPreviewTab } from '~/features/model/modelContracts'
import type { ModelResource } from '~/features/model/modelEditorResource'
import { buildFeatureGroups } from '~/workbench/tabs/featureGroups'
import {
  FeatureTabProjectKey,
  useFeatureTabProject,
  type FeatureTabOpenScope
} from '~/workbench/tabs/featureTabProject'
import { TabGroupsKey } from '~/workbench/tabs/tabGroups'
import { TabHost } from './tabHost'
import { EditorResourceRegistry } from '~/workbench/resources/editorResourceStore'
import { useIdeWorkspace } from '../../../test/workspace'
import { useFeatureTabNavigation } from '~/workbench/tabs/useFeatureTabNavigation'

vi.mock('~/files/bedrockFileTypes', () => ({
  bedrockFileType: (path: string) => (path.includes('/models/') ? 'geometry' : 'clientEntity'),
  resolveBedrockFileType: async (path: string) =>
    path.includes('/models/') ? 'geometry' : 'clientEntity'
}))

const ownerPath = 'RP/entity/cow.entity.json'
const geometryPath = 'RP/models/cow.geo.json'
const animationPath = 'RP/animations/cow.animation.json'
const otherAnimation = 'RP/animations/cow.walk.animation.json'
const files = [ownerPath, geometryPath, animationPath, otherAnimation]
const feature: FeatureGroup = {
  seedPath: ownerPath,
  seedIdentifier: 'demo:cow',
  members: [
    { path: ownerPath, kind: 'clientEntity', role: 'seed', identifiers: ['demo:cow'] },
    { path: geometryPath, kind: 'geometry', role: 'geometry', identifiers: [] },
    ...[animationPath, otherAnimation].map(path => ({
      path,
      kind: 'clientAnimation',
      role: 'animation',
      identifiers: []
    }))
  ]
}
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})
async function fixture() {
  const services = {
    parseJsonc: JSON.parse,
    readExternalText: async () => '{}',
    saveText: savesText(vi.fn(async () => {}))
  }
  const host = new TabHost(createEditorDefinitionRegistry(), {
    resources: new EditorResourceRegistry(editorServices(services))
  })
  const workspace = useIdeWorkspace([], { tabHost: host })
  workspace.resources.bindServices(editorServices(services))
  const studio = workspace.openEditorTab(
    createModelEditTab({ path: ownerPath, animationPath, initialTool: 'animate', preview: false })
  ).tab
  const session = host.acquire(studio)
  const model = session.resources.find(resource => resource.kind === 'collection') as ModelResource
  model.bindSources({
    geometryPath,
    animationPath
  })
  await model.flush()
  const note = workspace.open({ path: 'notes.txt', content: 'notes', preview: false }).tab
  const catalog = buildFeatureGroups([feature])[0]!
  const group = workspace.tabGroups.assemble([studio.id, note.id], {
    label: 'Cow',
    featureKey: catalog.key,
    expanded: true,
    activeTabId: studio.id
  })!
  const owner = {},
    paneId = workspace.focusedGroupId()
  const openFile = vi.fn(
    async (
      path: string,
      _groupId: string,
      current?: () => boolean,
      _related?: readonly string[],
      scope?: FeatureTabOpenScope
    ) => {
      if (!current?.()) return null
      const options = { activate: false, preserveViewIdentity: true }
      if (scope?.editorType === 'text')
        return workspace.open({
          path,
          content: '{}',
          preview: false,
          activate: false,
          reuseAcrossGroups: false
        }).tab.id
      if (scope?.editorType === 'model-preview')
        return workspace.openEditorTab(
          createModelPreviewTab({ path, preview: false }),
          undefined,
          options
        ).tab.id
      if (scope?.editorType === 'animation')
        return workspace.openEditorTab(
          createModelEditTab({
            path: ownerPath,
            animationPath: path,
            initialTool: 'animate',
            preview: false
          }),
          undefined,
          options
        ).tab.id
      throw new Error('Unexpected default open of an already represented studio source')
    }
  )
  let navigation!: ReturnType<typeof useFeatureTabNavigation>
  const wrapper = mountOwner(() => {
    const project = useFeatureTabProject({
      owner: () => owner,
      revision: () => '1',
      ready: () => true,
      indexError: () => null,
      importsState: () => 'ready',
      packRoots: () => ({ RP: 'resource' }),
      listGroups: async () => [feature],
      tabs: () => workspace.tabs(),
      representedPaths: tab => host.representedPaths(tab),
      editors: path => [
        { id: 'text', label: 'Text Editor', editorKind: 'file' },
        ...(path === geometryPath
          ? [{ id: 'model-preview', label: 'Model Preview', editorKind: 'model-preview' }]
          : []),
        ...([animationPath, otherAnimation].includes(path)
          ? [{ id: 'animation', label: 'Animation Editor', editorKind: 'model-edit' }]
          : [])
      ],
      files: () => files,
      isDirty: path => workspace.isDirtyNow(path),
      openFile
    })
    setContext(FeatureTabProjectKey, project)
    setContext(
      TabGroupsKey,
      createMemo(() => workspace.tabGroups)
    )
    navigation = useFeatureTabNavigation({
      descriptions: editorCatalog().tabs,
      tabs: () => workspace.tabs(),
      tabsNow: () => workspace.groupStore.listTabs(),
      groupId: () => paneId,
      activeTabId: () => workspace.groupStore.getGroup(paneId)?.activeTabId ?? null
    })
  })
  cleanups.push(async () => {
    wrapper.unmount()
    await workspace.disposeActivation()
  })
  await navigation.open(studio)
  return { navigation, host, workspace, studio, model, group, openFile, paneId }
}

describe('composite studio group navigation', () => {
  it('marks live Model-owned geometry, animation and curve sources represented without duplicating views', async () => {
    const f = await fixture()
    const represented = f.host.representedPaths(f.studio)
    expect(represented).toEqual(
      expect.arrayContaining([
        ownerPath,
        geometryPath,
        animationPath,
        animationEditorDataPath(animationPath)
      ])
    )
    for (const path of [ownerPath, geometryPath, animationPath]) {
      const item = f.navigation
        .sections()
        .flatMap(section => section.members)
        .find(item => item.path === path)!
      expect(item).toMatchObject({ path, added: true, openedTabId: f.studio.id })
    }
    const before = [...f.group.tabIds]
    await f.navigation.addFile(geometryPath)
    expect(f.openFile).not.toHaveBeenCalled()
    expect(f.group.tabIds).toEqual(before)
    await f.navigation.selectFile(geometryPath)
    expect(f.workspace.groupStore.getGroup(f.paneId)?.activeTabId).toBe(f.studio.id)
    expect(f.openFile).not.toHaveBeenCalled()
  })

  it('keeps explicit text, preview and alternate animation views distinct from composite ownership', async () => {
    const f = await fixture(),
      initialCount = f.group.tabIds.length
    await f.navigation.addFile(geometryPath, 'text')
    await f.navigation.addFile(geometryPath, 'model-preview')
    await f.navigation.addFile(otherAnimation, 'animation')
    await whenSettled()
    expect(f.openFile.mock.calls.map(call => call[4]?.editorType)).toEqual([
      'text',
      'model-preview',
      'animation'
    ])
    expect(f.openFile.mock.calls.every(call => call[4]?.activate === false)).toBe(true)
    expect(f.group.tabIds).toHaveLength(initialCount + 3)
    const tabs = f.group.tabIds.flatMap(id => f.workspace.groupStore.getTab(id) ?? [])
    expect(tabs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'file', path: geometryPath }),
        expect.objectContaining({ kind: 'model-preview', path: geometryPath }),
        expect.objectContaining({
          kind: 'model-edit',
          path: ownerPath,
          animationPath: otherAnimation,
          initialTool: 'animate',
          groupMemberPath: otherAnimation
        })
      ])
    )
    expect(f.studio.animationPath).toBe(animationPath)
    expect(f.workspace.groupStore.getGroup(f.paneId)?.activeTabId).toBe(f.studio.id)
    expect(f.model.sourceDocuments.value.geometry).toBe(f.workspace.getResource(geometryPath))
    expect(f.host.sourcePaths(f.studio)).toContain(animationPath)
    const count = f.group.tabIds.length
    await f.navigation.addFile(geometryPath, 'text')
    expect(f.group.tabIds).toHaveLength(count)
    expect(f.openFile).toHaveBeenCalledTimes(3)
  })
})
