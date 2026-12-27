import { createTestProjectWorkspace } from '../../../test/projectWorkspace'
import { createLifetime } from '~/runtime/owner'
import { createEffect, createMemo, createRoot, createSignal, setContext } from '@solidjs/signals'

import { afterEach, expect, it, vi } from 'vitest'
import { createIdeDocuments } from '~/composables/useIdeDocuments'
import { useIdeFileOpeners } from '~/composables/useIdeFileOpeners'
import { textureFileOpeners } from '~/features/texture/textureFileOpener'
import { imageBytesToPreviewUrl } from '~/shared/image/imageCodec'
import { ideContributions } from '~/workbench/editor/ideComposition'
import { installFeatures } from '../../../test/installFeatures'
import { FeatureTabProjectKey, useFeatureTabProject } from './featureTabProject'
import { TabGroupsKey } from './tabGroups'
import { useFeatureTabNavigation } from './useFeatureTabNavigation'

vi.mock('~/shared/image/imageCodec', () => ({ imageBytesToPreviewUrl: vi.fn() }))
vi.mock('~/utils/bedrockFileTypes', () => ({
  bedrockFileType: () => null,
  resolveBedrockFileType: async () => null
}))
afterEach(() => {
  vi.clearAllMocks()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it.each([
  { expanded: false, select: true },
  { expanded: true, select: true },
  { expanded: false, select: false }
])(
  'adopts a decoded texture with expanded=$expanded and foreground=$select',
  async ({ expanded, select }) => {
    vi.stubGlobal(
      'URL',
      class extends URL {
        static revokeObjectURL = vi.fn()
      }
    )
    const previous = ideContributions().listFeatures()
    installFeatures([{ id: 'texture-admission-test', openers: textureFileOpeners }])
    const documents = createIdeDocuments()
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
    const project = createTestProjectWorkspace({
      id: 'project',
      fs: {
        exists: vi.fn(async () => false),
        readBytes: vi.fn(async () => new Uint8Array([1, 2, 3])),
        readText
      }
    })
    let completeDecode!: (url: string) => void
    vi.mocked(imageBytesToPreviewUrl).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          completeDecode = resolve
        })
    )
    const openers = useIdeFileOpeners({
      workspace: project as never,
      documents,
      panels: { showPanel: vi.fn() } as never,
      languageService: { connection: createSignal(null) } as never,
      modelPreviewContext: createMemo(() => null),
      textureContext: createMemo(() => null),
      requestFeatureGroup: async () => ({}),
      editor: createSignal(null)[0]
    })
    let navigation!: ReturnType<typeof useFeatureTabNavigation>
    const owner = createLifetime()
    owner.run(() => {
      const features = useFeatureTabProject({
        owner: project.currentProject,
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
        tabs: () => documents.tabs(),
        currentTabs: () => documents.groupStore.listTabs(),
        groupId: () => paneId,
        activeTabId: () => documents.groupStore.getGroup(paneId)?.activeTabId ?? null
      })
    })
    const activeObservations: Array<string | null> = []
    const stop = createRoot(dispose => {
      let initialized = false
      createEffect(
        () => (() => documents.groups().find(pane => pane.id === paneId)?.activeTabId)(),
        (_nativeNext, _nativePrevious) => {
          if (!initialized) {
            initialized = true
            return
          }
          ;(() => {
            const id = _nativeNext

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
      await vi.waitFor(() => expect(imageBytesToPreviewUrl).toHaveBeenCalledOnce())
      expect(documents.groupStore.getGroup(paneId)?.activeTabId).toBe(anchor.id)
      expect(navigation.openTabId()).toBe(anchor.id)
      documents.focusGroup(otherPane)
      expect(documents.groupStore.getGroup(otherPane)?.activeTabId).toBe(note.id)
      completeDecode('blob:cow-texture')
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
      installFeatures(previous)
    }
  }
)
