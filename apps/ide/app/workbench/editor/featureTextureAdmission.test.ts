import { editorCatalog } from '../../../test/editors'
import { createTestProjectWorkspace } from '../../../test/projectWorkspace'
import { createLifetime } from '~/shared/owner'
import { createEffect, createMemo, createRoot, setContext } from '@solidjs/signals'

import { afterEach, expect, it, vi } from 'vitest'
import { createWorkspaceDocuments } from '../../../test/workspace'
import { useFileOpeners } from '~/files/useFileOpeners'
import { textureFileOpeners } from '~/features/texture/textureFileOpener'
import { openingEditor, replaceEditors } from '../../../test/editors'
import { FeatureTabProjectKey, useFeatureTabProject } from '~/workbench/tabs/featureTabProject'
import { TabGroupsKey } from '~/workbench/tabs/tabGroups'
import { useFeatureTabNavigation } from '~/workbench/tabs/useFeatureTabNavigation'

vi.mock('~/files/bedrockFileTypes', () => ({
  bedrockFileType: () => null,
  resolveBedrockFileType: async () => null
}))
afterEach(() => {
  vi.clearAllMocks()
  vi.restoreAllMocks()
})

it.each([
  { expanded: false, select: true },
  { expanded: true, select: true },
  { expanded: false, select: false }
])(
  'adopts a texture once it is read with expanded=$expanded and foreground=$select',
  async ({ expanded, select }) => {
    const restoreEditors = replaceEditors([
      { ...openingEditor('image', { label: 'Image' }), openers: textureFileOpeners }
    ])
    const documents = createWorkspaceDocuments()
    const anchor = documents.open({
      path: 'BP/entities/cow.json',
      content: '{}',
      preview: false
    }).tab
    const client = documents.open({ path: 'RP/entity/cow.json', content: '{}', preview: false }).tab
    const paneId = documents.groupStore.getFocusedGroupId()
    const otherPane = documents.createGroupBeside(paneId, 'after')!
    documents.focusGroup(otherPane)
    const note = documents.open({ path: 'notes.txt', content: 'Notes', preview: false }).tab
    documents.focusGroup(paneId)
    documents.setActiveTab(paneId, anchor.id)
    let completeEarlierRead!: () => void
    const earlierRead = new Promise<void>(resolve => {
      completeEarlierRead = resolve
    })
    const readText = vi.fn(async () => {
      await earlierRead
      return 'Earlier navigation'
    })
    const { promise: bytes, resolve: completeRead } = Promise.withResolvers<Uint8Array>()
    const readBytes = vi.fn(() => bytes)
    const project = createTestProjectWorkspace({
      id: 'project',
      fs: {
        exists: vi.fn(async () => false),
        readBytes,
        readText
      }
    })
    const openers = useFileOpeners({
      workspace: project as never,
      documents,
      panels: { showPanel: vi.fn() } as never,
      languageService: { connection: () => null } as never,
      modelPreviewContext: createMemo(() => null),
      textureContext: createMemo(() => null),
      requestFeatureGroup: async () => ({}),
      editor: () => null
    })
    let navigation!: ReturnType<typeof useFeatureTabNavigation>
    const owner = createLifetime()
    owner.run(() => {
      const features = useFeatureTabProject({
        owner: project.projectNow,
        revision: () => '1',
        ready: () => true,
        indexError: () => null,
        importsState: () => 'ready',
        packRoots: () => ({ BP: 'behavior', RP: 'resource' }),
        isDirty: () => false,
        tabs: () => documents.tabs(),
        listGroups: async () => [
          {
            seedPath: anchor.path,
            seedIdentifier: 'demo:cow',
            members: [
              { path: anchor.path, kind: 'entity', role: 'seed', identifiers: ['demo:cow'] },
              {
                path: 'RP/textures/entity/cow.png',
                kind: 'texture',
                role: 'texture',
                identifiers: []
              }
            ]
          }
        ],
        beginNavigation: openers.beginForegroundOpen,
        openFile: (path, groupId, current, related, scope) =>
          openers.openExplorerFileInGroup(path, groupId, current, related, {
            activate: scope?.activate
          })
      })
      setContext(FeatureTabProjectKey, features)
      setContext(
        TabGroupsKey,
        createMemo(() => documents.tabGroups)
      )
      navigation = useFeatureTabNavigation({
        descriptions: editorCatalog().tabs,
        tabs: () => documents.tabs(),
        tabsNow: () => documents.groupStore.listTabs(),
        groupId: () => paneId,
        activeTabId: () => documents.groupStore.getGroup(paneId)?.activeTabId ?? null
      })
    })
    const activeObservations: Array<string | null> = []
    const stop = createRoot(dispose => {
      let initialized = false
      createEffect(
        () => (() => documents.groups().find(pane => pane.id === paneId)?.activeTabId)(),
        (_next, _previous) => {
          if (!initialized) {
            initialized = true
            return
          }
          ;(() => {
            const id = _next

            const tab = id ? documents.groupStore.getTab(id) : undefined
            if (tab?.kind !== 'image') return
            const record = documents.tabGroups.groupForTab(tab.id)
            activeObservations.push(record?.featureKey ?? null)
            // The originating popup loses its owner when a standalone editor activates.
            if (!record) navigation.setOpen(anchor, false)
          })()
        }
      )
      return dispose
    })
    try {
      await navigation.open(anchor)
      const featureKey = navigation.groups()[0]!.id
      documents.tabGroups.assemble([anchor.id, client.id], {
        label: 'demo:cow',
        featureKey,
        expanded,
        activeTabId: anchor.id
      })
      const earlierOpening = openers.openExplorerFile('earlier.txt', { forceText: true })
      await vi.waitFor(() => expect(readText).toHaveBeenCalledOnce())
      const opening = select
        ? navigation.selectFile('RP/textures/entity/cow.png')
        : navigation.addFile('RP/textures/entity/cow.png')
      await vi.waitFor(() => expect(readBytes).toHaveBeenCalledOnce())
      expect(documents.groupStore.getGroup(paneId)?.activeTabId).toBe(anchor.id)
      expect(navigation.openTabId()).toBe(anchor.id)
      documents.focusGroup(otherPane)
      expect(documents.groupStore.getGroup(otherPane)?.activeTabId).toBe(note.id)
      completeRead(new Uint8Array([1, 2, 3]))
      await opening
      const texture = documents.tabs().find(tab => tab.kind === 'image')!
      expect(texture).toBeDefined()
      expect(documents.tabGroups.groupForTab(texture.id)?.tabIds).toEqual([
        anchor.id,
        client.id,
        texture.id
      ])
      expect(documents.groupStore.getGroup(paneId)?.activeTabId).toBe(
        select ? texture.id : anchor.id
      )
      expect(documents.groupStore.getGroup(otherPane)?.activeTabId).toBe(note.id)
      expect(documents.groupStore.getFocusedGroupId()).toBe(select ? paneId : otherPane)
      expect(activeObservations).toEqual(select ? [featureKey] : [])
      expect(navigation.openTabId()).toBe(select ? null : anchor.id)
      completeEarlierRead()
      await earlierOpening
      expect(documents.tabs().some(tab => tab.path === 'earlier.txt')).toBe(!select)
      expect(documents.groupStore.getGroup(paneId)?.activeTabId).toBe(
        select ? texture.id : anchor.id
      )
    } finally {
      completeEarlierRead()
      stop()
      owner.dispose()
      await documents.dispose()
      restoreEditors()
    }
  }
)
