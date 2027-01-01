import { createTestProjectWorkspace } from '../../test/projectWorkspace'
import { whenSettled } from '~/runtime/settled'
import { createLifetime } from '~/runtime/owner'
import { describe, expect, it, vi, onTestFinished } from 'vitest'

import { untrack } from '@solidjs/signals'
import type { OpenedProject } from '@salplabs/ide-runtime/browser/shell'
import { createIdeDocuments } from './useIdeDocuments'
import { useWorkspaceRecovery } from './useWorkspaceRecovery'
import {
  createFeatureCompositeProbe,
  featureCompositeProbeDefinition
} from '~/workbench/editor/featureTabTestFixtures'
import { createEditorDefinitionRegistry } from '../../test/editorRegistry'
import { createJsonFormTab } from '~/features/json-form/jsonFormContracts'
import { jsonFormEditorDefinition } from '~/features/json-form/jsonFormEditorDefinition'
import { workbenchEditorDefinitions } from '~/workbench/editor/builtinEditorDefinitions'
import { configureIdeFeatureEditors } from '~/workbench/editor/ideComposition'
import { DiscardedEdits } from '~/workbench/resources/discardedEdits'
import { createBinaryResource } from '~/workbench/resources/binaryResource'
import { storedSnapshot } from '../../test/recoverySnapshot'
import { useTabSession } from '~/workbench/editor/useTabSession'
import type {
  WorkspaceRecoverySnapshot,
  WorkspaceRecoveryStore
} from '~/workbench/editor/workspaceRecovery'

function fixture(
  store?: WorkspaceRecoveryStore,
  flushEditors?: () => Promise<void>,
  initiallyEmpty = false
) {
  const scope = createLifetime()
  const disk = new Map<string, string | Uint8Array>([
    ['a.ts', 'const a = 1'],
    ['b.ts', 'export const b = 2']
  ])
  const writeText = vi.fn(async (path: string, source: string) => {
    disk.set(path, source)
  })
  const readText = async (path: string) => {
    const value = disk.get(path)
    if (typeof value !== 'string') throw new Error(`Missing: ${path}`)
    return value
  }
  const initialProject = {
    id: 'p',
    origin: 'native',
    locationKey: '/test',
    fs: {
      readText,
      writeText,
      readBytes: async (path: string) => {
        const value = disk.get(path)
        if (!(value instanceof Uint8Array)) throw new Error(`Missing: ${path}`)
        return value
      }
    }
  } as unknown as OpenedProject
  const project = createTestProjectWorkspace<OpenedProject | null>(
    initiallyEmpty ? null : initialProject
  )
  const documents = createIdeDocuments()
  const registration = configureIdeFeatureEditors(documents.tabHost)
  documents.resources.bindServices({
    readText,
    readExternalText: readText,
    saveText: writeText
  })
  let snapshot: WorkspaceRecoverySnapshot | null = null
  const memory: WorkspaceRecoveryStore = store ?? {
    load: vi.fn(async () => (snapshot ? structuredClone(snapshot) : null)),
    save: vi.fn(async value => {
      snapshot = storedSnapshot(value)
    })
  }
  const report = vi.fn()
  const recovery = scope.run(() =>
    useWorkspaceRecovery({
      documents,
      project: project.project,
      currentProject: project.currentProject,
      subscribeProjectChange: project.subscribeProjectChange,
      store: memory,
      publishBinary: vi.fn(),
      report,
      flushEditors
    })
  )!
  return {
    scope,
    disk,
    project,
    initialProject,
    documents,
    recovery,
    store: memory,
    report,
    writeText,
    snapshot: () => snapshot,
    async close() {
      recovery.dispose()
      scope.dispose()
      await registration.close()
      await documents.dispose()
    }
  }
}

describe('workspace recovery', () => {
  it('admits project-change recovery before UI publication and journals drafts with split groups automatically', async () => {
    const first = fixture(undefined, undefined, true)
    let restarted: ReturnType<typeof fixture> | undefined
    let opening = Promise.resolve()
    const stop = first.project.subscribeProjectChange((_previous, next) => {
      opening = next ? first.recovery.open(next) : Promise.resolve()
    })
    try {
      first.project.select(first.initialProject)
      // The semantic project event runs before the native presentation catches up.
      expect(first.project.project()).toBeNull()
      await opening
      expect(first.store.load).toHaveBeenCalledWith('native:/test')
      const a = first.documents.open({ path: 'a.ts', content: 'const a = 1', preview: false }).tab
      const pane = first.documents.groupStore.listGroups()[0]!.id
      const other = first.documents.createGroupBeside(pane, 'after')!
      const b = first.documents.open({
        path: 'b.ts',
        content: 'export const b = 2',
        preview: false
      }).tab
      await first.documents
        .getResource(a.path)!
        .commit('unsaved native restart draft', { allowInvalid: true })
      await vi.waitFor(() => {
        expect(first.snapshot()?.drafts).toContainEqual({
          kind: 'text',
          path: 'a.ts',
          source: 'unsaved native restart draft',
          baseline: 'const a = 1'
        })
        expect(first.snapshot()?.groups).toHaveLength(2)
        expect(first.snapshot()?.tabs.map(tab => tab.id)).toEqual([a.id, b.id])
      })
      const saved = structuredClone(first.snapshot()!)
      restarted = fixture({ load: async () => saved, save: vi.fn() }, undefined, true)
      let restoring = Promise.resolve()
      const next = restarted
      const stopRestoring = next.project.subscribeProjectChange((_previous, opened) => {
        restoring = opened ? next.recovery.open(opened) : Promise.resolve()
      })
      try {
        next.project.select(next.initialProject)
        expect(next.project.project()).toBeNull()
        await restoring
        expect(next.documents.groupStore.getGroup(other)?.activeTabId).toBe(b.id)
        expect(next.documents.groupStore.getTab(a.id)?.path).toBe('a.ts')
        expect(next.documents.getResource('a.ts')?.snapshot()).toMatchObject({
          source: 'unsaved native restart draft',
          dirty: true
        })
      } finally {
        stopRestoring()
      }
    } finally {
      stop()
      await first.close()
      await restarted?.close()
    }
  })

  it('automatically journals group-only changes without requiring an explicit save', async () => {
    const test = fixture()
    try {
      await test.recovery.open(test.project.currentProject()!)
      const a = test.documents.open({ path: 'a.ts', content: 'const a = 1', preview: false }).tab
      const b = test.documents.open({
        path: 'b.ts',
        content: 'export const b = 2',
        preview: false
      }).tab
      test.documents.tabGroups.merge(a.id, b.id)
      const group = test.documents.tabGroups.groupForTab(a.id)!
      test.documents.tabGroups.rename(group.id, 'Remember Me')
      test.documents.tabGroups.toggleExpanded(group.id)
      await vi.waitFor(() =>
        expect(test.snapshot()?.tabGroups).toEqual([
          expect.objectContaining({ id: group.id, label: 'Remember Me', expanded: false })
        ])
      )
      test.documents.tabGroups.toggleExpanded(group.id)
      test.documents.moveTab(a.id, group.paneId, 0, group.id)
      await vi.waitFor(() =>
        expect(test.snapshot()?.tabGroups).toEqual([
          expect.objectContaining({ id: group.id, expanded: true, tabIds: [a.id, b.id] })
        ])
      )
    } finally {
      await test.close()
    }
  })

  it('automatically journals an admitted Visual navigation command and restores it after restart', async () => {
    const first = fixture()
    let restarted: ReturnType<typeof fixture> | undefined
    const path = 'entity.json',
      source = '{"minecraft:entity":{"description":{"identifier":"test:persisted"}}}'
    try {
      first.disk.set(path, source)
      await first.recovery.open(first.project.currentProject()!)
      const file = first.documents.open({ path, content: source, preview: false }).tab
      const visual = createJsonFormTab({
        id: 'recovered-visual-focus',
        path,
        documentId: file.documentId
      })
      await first.documents.tabHost.prepare(visual)
      first.documents.openEditorTab(visual)
      const session = first.documents.tabHost.acquire(visual)
      await Promise.all(session.resources.map(resource => resource.flush?.()))
      // Let initial layout/source work finish journaling before navigation.
      await vi.waitFor(() => expect(first.snapshot()?.viewStates[visual.id]).toBeDefined())
      expect(first.snapshot()?.viewStates[visual.id]?.value).toEqual({})
      session.updateViewState!(draft =>
        jsonFormEditorDefinition.actionAdapter.writeState(draft, { page: '/minecraft:entity' })
      )
      // No checkpoint/save call: the view-state command must schedule recovery.
      await vi.waitFor(() =>
        expect(first.snapshot()?.viewStates[visual.id]?.value).toMatchObject({
          jsonForm: { page: '/minecraft:entity' }
        })
      )
      const saved = structuredClone(first.snapshot()!)
      restarted = fixture({ load: async () => saved, save: vi.fn() })
      restarted.disk.set(path, source)
      await restarted.recovery.open(restarted.project.currentProject()!)
      const restored = restarted.documents.tabs().find(tab => tab.id === visual.id)!
      const restoredSession = restarted.documents.tabHost.acquire(restored)
      expect(restoredSession.viewState).toMatchObject({ jsonForm: { page: '/minecraft:entity' } })
    } finally {
      await first.close()
      await restarted?.close()
    }
  })

  it('checkpoints and restores group order, expansion, recents, active member, split pane and unsaved resources after restart', async () => {
    const first = fixture()
    let restarted: ReturnType<typeof fixture> | undefined
    try {
      await first.recovery.open(first.project.currentProject()!)
      const a = first.documents.open({ path: 'a.ts', content: 'const a = 1', preview: false }).tab
      const b = first.documents.open({
        path: 'b.ts',
        content: 'export const b = 2',
        preview: false
      }).tab
      first.documents.tabGroups.merge(a.id, b.id)
      const group = first.documents.tabGroups.groupForTab(a.id)!
      first.documents.tabGroups.rename(group.id, 'Working Set')
      first.documents.moveTab(a.id, group.paneId, 0, group.id)
      first.documents.setActiveTab(group.paneId, b.id)
      first.documents.tabGroups.toggleExpanded(group.id)
      const other = first.documents.createGroupBeside(group.paneId, 'after')!
      first.disk.set('notes.ts', 'notes')
      const notes = first.documents.open({ path: 'notes.ts', content: 'notes', preview: false }).tab
      first.documents.focusGroup(group.paneId)
      await first.documents
        .getResource(a.path)!
        .commit('recovered unsaved source', { allowInvalid: true })
      await first.recovery.checkpoint()
      const stored = structuredClone(first.snapshot()!)
      restarted = fixture({ load: async () => structuredClone(stored), save: vi.fn() })
      restarted.disk.set('notes.ts', 'notes')
      await restarted.recovery.open(restarted.project.currentProject()!)
      expect(restarted.recovery.ready()).toBe(true)
      expect(restarted.documents.tabGroups.snapshot()).toEqual(stored.tabGroups)
      expect(restarted.documents.tabGroups.get(group.id)).toMatchObject({
        label: 'Working Set',
        expanded: false,
        tabIds: [a.id, b.id],
        recentTabIds: [b.id, a.id]
      })
      expect(restarted.documents.groupStore.getGroup(group.paneId)?.activeTabId).toBe(b.id)
      expect(restarted.documents.groupStore.getGroup(other)?.tabIds).toEqual([notes.id])
      expect(restarted.documents.focusedGroupId()).toBe(group.paneId)
      expect(restarted.documents.getResource(a.path)?.source.value).toBe('recovered unsaved source')
      expect(restarted.documents.getResource(a.path)?.dirty.value).toBe(true)
      expect(restarted.documents.tabGroups.visibleTabs(group.paneId).map(tab => tab.id)).toEqual([
        b.id
      ])
    } finally {
      await first.close()
      await restarted?.close()
    }
  })

  it('restores distinct composite views of one owner and dissolves a group whose second view cannot recover', async () => {
    const first = fixture()
    let restarted: ReturnType<typeof fixture> | undefined
    let missing: ReturnType<typeof fixture> | undefined
    const registry = () =>
      createEditorDefinitionRegistry([
        ...workbenchEditorDefinitions,
        featureCompositeProbeDefinition
      ])
    try {
      first.documents.tabHost.configureRegistry(registry())
      await first.recovery.open(first.project.currentProject()!)
      const a = createFeatureCompositeProbe({ path: 'model.json', memberSource: 'walk.json' })
      const b = createFeatureCompositeProbe({ path: 'model.json', memberSource: 'run.json' })
      first.documents.openEditorTab(a, undefined, { preserveViewIdentity: true })
      first.documents.openEditorTab(b, undefined, { preserveViewIdentity: true })
      first.documents.tabGroups.merge(a.id, b.id)
      const group = first.documents.tabGroups.groupForTab(a.id)!
      first.documents.tabGroups.toggleExpanded(group.id)
      first.documents.setActiveTab(group.paneId, b.id)
      await first.recovery.checkpoint()
      const stored = structuredClone(first.snapshot()!)
      restarted = fixture({ load: async () => structuredClone(stored), save: vi.fn() })
      restarted.documents.tabHost.configureRegistry(registry())
      await restarted.recovery.open(restarted.project.currentProject()!)
      expect(
        restarted.documents.tabs().map(tab => restarted!.documents.tabHost.identity(tab))
      ).toEqual(['model.json:walk.json', 'model.json:run.json'])
      expect(restarted.documents.tabGroups.memberPath(a.id)).toBe('walk.json')
      expect(restarted.documents.tabGroups.memberPath(b.id)).toBe('run.json')
      expect(restarted.documents.tabGroups.get(group.id)?.recentTabIds[0]).toBe(b.id)
      stored.tabs = stored.tabs.filter(tab => tab.id === a.id)
      missing = fixture({ load: async () => structuredClone(stored), save: vi.fn() })
      missing.documents.tabHost.configureRegistry(registry())
      await missing.recovery.open(missing.project.currentProject()!)
      expect(missing.documents.tabGroups.list()).toEqual([])
      expect(missing.documents.tabs()[0]?.featureSlot).toBeUndefined()
      expect(missing.documents.tabGroups.visibleTabs(group.paneId).map(tab => tab.id)).toEqual([
        a.id
      ])
    } finally {
      await first.close()
      await restarted?.close()
      await missing?.close()
    }
  })

  it('does not discard replacement-project drafts after an old editor flush completes', async () => {
    let finish!: () => void
    let started!: () => void
    const gate = new Promise<void>(resolve => {
      finish = resolve
    })
    const flushing = new Promise<void>(resolve => {
      started = resolve
    })
    let blocked = false
    const snapshots = new Map<string, WorkspaceRecoverySnapshot>()
    const test = fixture(
      {
        load: async key => structuredClone(snapshots.get(key) ?? null),
        save: async value => {
          snapshots.set(value.projectKey, storedSnapshot(value))
        }
      },
      async () => {
        if (blocked) {
          started()
          await gate
        }
      }
    )
    try {
      await test.recovery.open(test.project.currentProject()!)
      test.documents.open({ path: 'a.ts', content: 'const a = 1', preview: false })
      await test.documents.getResource('a.ts')!.commit('old edit', { allowInvalid: true })
      await test.recovery.checkpoint()
      blocked = true
      const pending = test.recovery.discard(new DiscardedEdits(test.documents.unsavedWithin()))
      await flushing
      blocked = false
      test.project.select(() => ({
        ...test.project.currentProject()!,
        id: 'other',
        locationKey: '/other'
      }))
      await test.documents.disposeActivation()
      await test.recovery.open(test.project.currentProject()!)
      test.documents.open({ path: 'b.ts', content: 'export const b = 2', preview: false })
      await test.documents.getResource('b.ts')!.commit('replacement edit', { allowInvalid: true })
      finish()
      await pending
      await test.recovery.checkpoint()
      expect(snapshots.get('native:/other')!.drafts).toEqual([
        { kind: 'text', path: 'b.ts', source: 'replacement edit', baseline: 'export const b = 2' }
      ])
    } finally {
      finish()
      await test.close()
    }
  })

  it('abandons an old restore when the document activation changes under the same project ID', async () => {
    const initial = fixture()
    await initial.recovery.open(initial.project.currentProject()!)
    initial.documents.open({ path: 'a.ts', content: 'const a = 1', preview: false })
    await initial.recovery.checkpoint()
    let finish!: (value: WorkspaceRecoverySnapshot) => void
    const pendingSnapshot = new Promise<WorkspaceRecoverySnapshot>(resolve => {
      finish = resolve
    })
    const test = fixture({ load: () => pendingSnapshot, save: vi.fn() })
    try {
      const pending = test.recovery.open(test.project.currentProject()!)
      await whenSettled()
      await test.documents.disposeActivation()
      finish(initial.snapshot()!)
      await pending
      expect(test.recovery.ready()).toBe(false)
      expect(test.documents.tabs()).toEqual([])
      expect(test.documents.resources.list()).toEqual([])
    } finally {
      finish(initial.snapshot()!)
      await initial.close()
      await test.close()
    }
  })

  it('restores clean hidden studios without acquiring their resource sessions', async () => {
    const initial = fixture()
    await initial.recovery.open(initial.project.currentProject()!)
    await initial.recovery.checkpoint()
    const snapshot = initial.snapshot()!
    snapshot.tabs = [
      {
        kind: 'structure',
        id: 'hidden',
        path: 'BP/a.mcstructure',
        title: 'Structure',
        mode: 'edit',
        preview: false
      }
    ]
    snapshot.groups[0]!.tabIds = ['hidden']
    snapshot.groups[0]!.activeTabId = 'hidden'
    const test = fixture({ load: async () => structuredClone(snapshot), save: vi.fn() })
    const acquire = vi.spyOn(test.documents.tabHost, 'acquire')
    try {
      await test.recovery.open(test.project.currentProject()!)
      expect(test.recovery.ready()).toBe(true)
      expect(test.documents.tabs()[0]).toMatchObject({ kind: 'structure', id: 'hidden' })
      expect(acquire).not.toHaveBeenCalled()
      expect(test.documents.resources.forPath('BP/a.mcstructure')).toEqual([])
    } finally {
      await initial.close()
      await test.close()
    }
  })

  it('keeps the tab of a file that cannot be read right now, and reads it again on request', async () => {
    const initial = fixture()
    await initial.recovery.open(initial.project.currentProject()!)
    for (const [path, content] of [
      ['a.ts', 'const a = 1'],
      ['b.ts', 'export const b = 2']
    ] as const)
      initial.documents.open({ path, content, preview: false })
    const media = {
      kind: 'audio',
      objectUrl: 'blob:old',
      mime: 'audio/ogg',
      preview: false
    } as const
    initial.documents.openMedia({ ...media, path: 'a.ogg' })
    initial.documents.openMedia({ ...media, path: 'b.ogg' })
    await initial.recovery.checkpoint()

    const test = fixture(initial.store)
    const { fs } = test.initialProject
    const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:new')
    const refuse = async (path: string): Promise<never> => {
      // The files with a "b" are gone, the others only unreadable.
      if (path.startsWith('b')) throw new DOMException('No such file.', 'NotFoundError')
      throw new DOMException('The disk is asleep.', 'NotReadableError')
    }
    vi.spyOn(fs, 'readText').mockImplementation(refuse)
    vi.spyOn(fs, 'readBytes').mockImplementation(refuse)
    test.documents.resources.bindServices({ readExternalText: path => fs.readText(path) })
    const openPaths = () => test.documents.tabs().map(tab => 'path' in tab && tab.path)
    try {
      await test.recovery.open(test.project.currentProject()!)
      expect(openPaths()).toEqual(['a.ts', 'a.ogg'])
      await test.recovery.checkpoint()
      expect(test.recovery.error()).toBeNull()
      expect(test.snapshot() ?? initial.snapshot()).toMatchObject({
        tabs: [{ path: 'a.ts' }, { path: 'a.ogg' }],
        drafts: []
      })
      const text = test.documents.getResource('a.ts')!
      expect(text.snapshot()).toMatchObject({ error: 'The disk is asleep.', dirty: false })
      const sound = test.documents.groupStore.getTab(test.documents.tabs()[1]!.id)!
      expect(() => test.documents.tabHost.acquire(sound)).toThrow('has not been read yet')
      const pane = test.scope.run(() => useTabSession(() => sound, test.documents.tabHost))!
      await vi.waitFor(() => expect(untrack(pane.error)).toBe('The disk is asleep.'))
      expect(untrack(pane.session)).toBeNull()

      vi.mocked(fs.readText).mockResolvedValue('const a = 1')
      vi.mocked(fs.readBytes).mockResolvedValue(new Uint8Array([1]))
      await text.revert()
      expect(text.snapshot()).toMatchObject({ source: 'const a = 1', error: null, dirty: false })
      pane.retry()
      await vi.waitFor(() => expect(untrack(pane.session)?.tab).toBe(sound))
      expect(untrack(pane.error)).toBeNull()
      expect(sound).toMatchObject({ objectUrl: 'blob:new' })
    } finally {
      await initial.close()
      await test.close()
      createUrl.mockRestore()
    }
  })

  it('starts every tab restore together and keeps stored order', async () => {
    const initial = fixture()
    await initial.recovery.open(initial.project.currentProject()!)
    await initial.recovery.checkpoint()
    const snapshot = initial.snapshot()!
    snapshot.tabs = [
      {
        kind: 'structure',
        id: 'first',
        path: 'BP/a.mcstructure',
        title: 'A',
        mode: 'edit',
        preview: false
      },
      {
        kind: 'structure',
        id: 'second',
        path: 'BP/b.mcstructure',
        title: 'B',
        mode: 'edit',
        preview: false
      }
    ]
    snapshot.groups[0]!.tabIds = ['first', 'second']
    snapshot.groups[0]!.activeTabId = 'first'
    const test = fixture({ load: async () => structuredClone(snapshot), save: vi.fn() })
    const restoreTab = test.documents.tabHost.restoreTab.bind(test.documents.tabHost)
    let inFlight = 0
    let peak = 0
    vi.spyOn(test.documents.tabHost, 'restoreTab').mockImplementation(async (...args) => {
      peak = Math.max(peak, ++inFlight)
      await new Promise(resolve => setTimeout(resolve, 5))
      try {
        return await restoreTab(...args)
      } finally {
        inFlight--
      }
    })
    try {
      await test.recovery.open(test.project.currentProject()!)
      expect(peak).toBe(2)
      expect(test.documents.tabs().map(tab => tab.id)).toEqual(['first', 'second'])
    } finally {
      await initial.close()
      await test.close()
    }
  })

  it('keeps tabs the user opens while the saved layout restores, after the restored ones', async () => {
    const initial = fixture()
    await initial.recovery.open(initial.project.currentProject()!)
    initial.documents.open({ path: 'a.ts', content: 'const a = 1', preview: false })
    await initial.recovery.checkpoint()
    const snapshot = initial.snapshot()!
    let release!: () => void
    const loaded = new Promise<void>(resolve => {
      release = resolve
    })
    const test = fixture({
      load: async () => {
        await loaded
        return structuredClone(snapshot)
      },
      save: vi.fn()
    })
    const releaseRecoveryTab = vi.spyOn(test.documents.tabHost, 'releaseRecoveryTab')
    try {
      const restoring = test.recovery.open(test.project.currentProject()!)
      test.documents.open({ path: 'b.ts', content: 'export const b = 2' })
      release()
      await restoring
      expect(test.recovery.ready()).toBe(true)
      expect(test.documents.tabs().map(tab => tab.path)).toEqual(['a.ts', 'b.ts'])
      expect(test.documents.activeTab()?.path).toBe('b.ts')
      expect(releaseRecoveryTab).not.toHaveBeenCalled()
    } finally {
      await initial.close()
      await test.close()
    }
  })

  it('releases a restored preview the user replaces during restore only once', async () => {
    const initial = fixture()
    await initial.recovery.open(initial.project.currentProject()!)
    initial.documents.open({ path: 'a.ts', content: 'const a = 1' })
    await initial.recovery.checkpoint()
    const snapshot = initial.snapshot()!
    let release!: () => void
    const loaded = new Promise<void>(resolve => {
      release = resolve
    })
    const test = fixture({
      load: async () => {
        await loaded
        return structuredClone(snapshot)
      },
      save: vi.fn()
    })
    const releaseRecoveryTab = vi.spyOn(test.documents.tabHost, 'releaseRecoveryTab')
    try {
      const restoring = test.recovery.open(test.project.currentProject()!)
      test.documents.open({ path: 'b.ts', content: 'export const b = 2' })
      release()
      await restoring
      expect(test.documents.tabs().map(tab => tab.path)).toEqual(['b.ts'])
      // `openEditorTab` already released the replaced preview.
      expect(releaseRecoveryTab).not.toHaveBeenCalled()
    } finally {
      await initial.close()
      await test.close()
    }
  })

  it('keeps one agent tab when the user opens a restored thread during restore', async () => {
    const initial = fixture()
    await initial.recovery.open(initial.project.currentProject()!)
    initial.documents.openAgentThread({ threadId: 'thread', title: 'Agent conversation' })
    initial.documents.open({ path: 'a.ts', content: 'const a = 1', preview: false })
    await initial.recovery.checkpoint()
    const snapshot = initial.snapshot()!
    let release!: () => void
    const loaded = new Promise<void>(resolve => {
      release = resolve
    })
    const test = fixture({
      load: async () => {
        await loaded
        return structuredClone(snapshot)
      },
      save: vi.fn()
    })
    try {
      const restoring = test.recovery.open(test.project.currentProject()!)
      test.documents.openAgentThread({ threadId: 'thread', title: 'Agent conversation' })
      test.documents.openAgentThread({ threadId: 'other', title: 'Other thread' })
      release()
      await restoring
      expect(test.documents.tabs().map(tab => tab.kind === 'agent' && tab.threadId)).toEqual([
        'thread',
        false,
        'other'
      ])
      expect(test.documents.activeTab()).toMatchObject({ kind: 'agent', threadId: 'other' })
    } finally {
      await initial.close()
      await test.close()
    }
  })

  it('focuses the restored tab when the user opened the same file during restore', async () => {
    const initial = fixture()
    await initial.recovery.open(initial.project.currentProject()!)
    initial.documents.open({ path: 'a.ts', content: 'const a = 1', preview: false })
    initial.documents.open({ path: 'b.ts', content: 'export const b = 2', preview: false })
    await initial.recovery.checkpoint()
    const snapshot = initial.snapshot()!
    let release!: () => void
    const loaded = new Promise<void>(resolve => {
      release = resolve
    })
    const test = fixture({
      load: async () => {
        await loaded
        return structuredClone(snapshot)
      },
      save: vi.fn()
    })
    try {
      const restoring = test.recovery.open(test.project.currentProject()!)
      test.documents.open({ path: 'a.ts', content: 'const a = 1', preview: false })
      release()
      await restoring
      expect(test.documents.tabs().map(tab => tab.path)).toEqual(['a.ts', 'b.ts'])
      expect(test.documents.activeTab()?.path).toBe('a.ts')
    } finally {
      await initial.close()
      await test.close()
    }
  })

  it('restores pathless agent tabs through their feature without recovering provider state', async () => {
    const initial = fixture()
    await initial.recovery.open(initial.project.currentProject()!)
    initial.documents.openAgentThread({ threadId: 'provider-thread', title: 'Agent conversation' })
    await initial.recovery.checkpoint()
    const snapshot = initial.snapshot()!
    const test = fixture({ load: async () => structuredClone(snapshot), save: vi.fn() })
    try {
      await test.recovery.open(test.project.currentProject()!)
      expect(test.documents.tabs()).toEqual([
        expect.objectContaining({ kind: 'agent', threadId: 'provider-thread', path: '' })
      ])
      expect(test.documents.resources.list()).toEqual([])
    } finally {
      await initial.close()
      await test.close()
    }
  })

  it('releases replaced preview URLs when retrying a failed layout restore', async () => {
    const initial = fixture()
    await initial.recovery.open(initial.project.currentProject()!)
    await initial.recovery.checkpoint()
    const snapshot = initial.snapshot()!
    snapshot.tabs = [
      { kind: 'audio', id: 'audio', path: 'sound.ogg', title: 'Sound', preview: false }
    ]
    snapshot.groups[0]!.tabIds = ['audio']
    snapshot.groups[0]!.activeTabId = 'audio'
    const createUrl = vi
      .spyOn(URL, 'createObjectURL')
      .mockReturnValueOnce('blob:first-restore')
      .mockReturnValue('blob:retry')
    const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const test = fixture({ load: async () => structuredClone(snapshot), save: vi.fn() })
    test.disk.set('sound.ogg', new Uint8Array([1]))
    vi.spyOn(test.documents.controller, 'flush').mockRejectedValueOnce(
      new Error('Failed to finish restore')
    )
    try {
      await test.recovery.open(test.project.currentProject()!)
      expect(test.recovery.ready()).toBe(false)
      expect(test.documents.activeTab()).toMatchObject({ objectUrl: 'blob:first-restore' })
      await test.recovery.retry()
      expect(test.recovery.ready()).toBe(true)
      expect(test.documents.activeTab()).toMatchObject({ objectUrl: 'blob:retry' })
      expect(revokeUrl).toHaveBeenCalledExactlyOnceWith('blob:first-restore')
    } finally {
      await initial.close()
      await test.close()
      createUrl.mockRestore()
      revokeUrl.mockRestore()
    }
  })
  it('does not acquire restored tabs after a project switches during layout publication', async () => {
    const first = fixture()
    await first.recovery.open(first.project.currentProject()!)
    first.documents.open({ path: 'a.ts', content: 'const a = 1', preview: false })
    await first.recovery.checkpoint()
    const snapshot = first.snapshot()!
    const test = fixture({ load: async () => structuredClone(snapshot), save: vi.fn() })
    const restoreLayout = test.documents.groupStore.restoreLayout.bind(test.documents.groupStore)
    vi.spyOn(test.documents.groupStore, 'restoreLayout').mockImplementation((...args) => {
      restoreLayout(...args)
      void whenSettled(() => {
        test.project.select(() => ({
          ...test.project.currentProject()!,
          id: 'other',
          locationKey: '/other'
        }))
      })
    })
    const acquire = vi.spyOn(test.documents.tabHost, 'acquire')
    await test.recovery.open(test.project.currentProject()!)
    expect(acquire).not.toHaveBeenCalled()
    expect(test.recovery.ready()).toBe(false)
    await first.close()
    await test.close()
  })
  it('refreshes a missing conflict file on Retry before offering the project version', async () => {
    const initial = fixture()
    await initial.recovery.open(initial.project.currentProject()!)
    initial.documents.open({ path: 'a.ts', content: 'const a = 1', preview: false })
    await initial.documents.getResource('a.ts')!.commit('recovered edit', { allowInvalid: true })
    await initial.recovery.checkpoint()
    const snapshot = initial.snapshot()!
    const test = fixture({ load: async () => structuredClone(snapshot), save: vi.fn() })
    test.disk.delete('a.ts')
    await test.recovery.open(test.project.currentProject()!)
    expect(test.recovery.conflictChoices()).toEqual([{ path: 'a.ts', canUseDisk: false }])
    test.disk.set('a.ts', 'returned project version')
    await test.recovery.retry()
    expect(test.recovery.conflictChoices()).toEqual([{ path: 'a.ts', canUseDisk: true }])
    await test.recovery.resolveConflict('a.ts', true)
    expect(test.documents.getResource('a.ts')!.source.value).toBe('returned project version')
    expect(test.documents.getResource('a.ts')!.dirty.value).toBe(false)
    await initial.close()
    await test.close()
  })
  it('preserves an unapplied older copy when newer edits share its source path', async () => {
    const initial = fixture()
    await initial.recovery.open(initial.project.currentProject()!)
    await initial.recovery.checkpoint()
    const snapshot = initial.snapshot()!
    snapshot.drafts = [
      { kind: 'text', path: 'a.ts', source: 'older draft', baseline: 'const a = 1' },
      { kind: 'text', path: 'a.ts', source: 'newer draft', baseline: 'const a = 1' }
    ]
    let written: WorkspaceRecoverySnapshot | null = null
    const test = fixture({
      load: async () => structuredClone(snapshot),
      save: async value => {
        written = storedSnapshot(value)
      }
    })
    await test.recovery.open(test.project.currentProject()!)
    expect(test.documents.getResource('a.ts')!.source.value).toBe('newer draft')
    expect(test.recovery.retainedPaths()).toEqual(['a.ts'])
    await test.documents.getResource('a.ts')!.commit('latest edit', { allowInvalid: true })
    await test.recovery.checkpoint()
    expect((written as WorkspaceRecoverySnapshot | null)?.drafts).toEqual([
      { kind: 'text', path: 'a.ts', source: 'older draft', baseline: 'const a = 1' },
      { kind: 'text', path: 'a.ts', source: 'latest edit', baseline: 'const a = 1' }
    ])
    await initial.close()
    await test.close()
  })
  it('keeps drafts it could not open when other changes are discarded', async () => {
    const initial = fixture()
    await initial.recovery.open(initial.project.currentProject()!)
    await initial.recovery.checkpoint()
    const snapshot = initial.snapshot()!
    const older = {
      kind: 'text',
      path: 'a.ts',
      source: 'older draft',
      baseline: 'const a = 1'
    } as const
    snapshot.drafts = [older, { ...older, source: 'newer draft' }]
    let written: WorkspaceRecoverySnapshot | null = null
    const test = fixture({
      load: async () => structuredClone(snapshot),
      save: async value => {
        written = storedSnapshot(value)
      }
    })
    await test.recovery.open(test.project.currentProject()!)
    expect(test.recovery.retainedPaths()).toEqual(['a.ts'])
    // File > Revert and leaving the project both discard what is open.
    await test.recovery.discard(new DiscardedEdits(test.documents.unsavedWithin()))
    expect(test.recovery.retainedPaths()).toEqual(['a.ts'])
    expect((written as WorkspaceRecoverySnapshot | null)?.drafts).toEqual([older])
    await test.recovery.discardRetained()
    expect(test.recovery.retainedPaths()).toEqual([])
    expect((written as WorkspaceRecoverySnapshot | null)?.drafts).toEqual([])
    await initial.close()
    await test.close()
  })
  it('recognizes a draft already saved before a crash and does not revive it as an edit', async () => {
    const first = fixture()
    await first.recovery.open(first.project.currentProject()!)
    first.documents.open({ path: 'a.ts', content: 'const a = 1', preview: false })
    await first.documents.getResource('a.ts')!.commit('const a = 5', { allowInvalid: true })
    await first.recovery.checkpoint()
    const stored = first.snapshot()!
    const second = fixture({ load: async () => structuredClone(stored), save: vi.fn() })
    second.disk.set('a.ts', 'const a = 5')
    await second.recovery.open(second.project.currentProject()!)
    expect(second.documents.getResource('a.ts')!.source.value).toBe('const a = 5')
    expect(second.documents.getResource('a.ts')!.dirty.value).toBe(false)
    expect(second.documents.getResource('a.ts')!.sourceConflict.value).toBe(false)
    await first.close()
    await second.close()
  })
  it('retains conflicting portable session drafts and retries them without saving project data', async () => {
    const initial = fixture()
    await initial.recovery.open(initial.project.currentProject()!)
    await initial.recovery.checkpoint()
    const snapshot = initial.snapshot()!
    const value = { cells: [{ before: 1, after: 2, voxelData: new Uint8Array([7]) }] }
    snapshot.drafts = [{ kind: 'session', path: 'worlds/test', type: 'test-session', value }]
    const save = vi.fn()
    const test = fixture({ load: async () => structuredClone(snapshot), save })
    const restoreSessionDraft = vi.fn(async () => false)
    const base = createBinaryResource({
      identity: 'session:test',
      sourcePaths: ['worlds/test'],
      decode: bytes => bytes,
      encode: value => value,
      clone: value => value
    })
    const resource = Object.assign(base, { restoreSessionDraft })
    const handle = test.documents.resources.acquire(resource.identity, () => resource)
    await test.recovery.open(test.project.currentProject()!)
    expect(test.recovery.retainedPaths()).toEqual(['worlds/test'])
    expect(restoreSessionDraft).toHaveBeenCalledWith(value)
    restoreSessionDraft.mockResolvedValue(true)
    await test.recovery.retry()
    expect(test.recovery.retainedPaths()).toEqual([])
    expect(test.writeText).not.toHaveBeenCalled()
    handle.release()
    await initial.close()
    await test.close()
  })
  it('comes back to where the text was when the page went away', async () => {
    const left = new Map<string, string>()
    const page = new EventTarget()
    vi.stubGlobal('window', page)
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => left.get(key) ?? null,
      setItem: (key: string, value: string) => void left.set(key, value),
      removeItem: (key: string) => void left.delete(key)
    })
    onTestFinished(() => void vi.unstubAllGlobals())
    const first = fixture()
    await first.recovery.open(first.project.currentProject()!)
    const { tab } = first.documents.open({ path: 'a.ts', content: 'const a = 1', preview: false })
    first.documents.tabHost.acquire(tab)
    let line = 1
    first.documents.tabState.connect(tab.id, () => ({
      textScroll: { line, offset: 0, left: 0 },
      jsonForm: { scroll: line }
    }))
    await first.recovery.checkpoint()
    // Nothing notices that the text was scrolled, until the page goes away.
    line = 7
    page.dispatchEvent(new Event('pagehide'))
    const stored = structuredClone(first.snapshot()!)
    expect(stored.viewStates[tab.id]!.value).toMatchObject({ textScroll: { line: 1 } })
    const second = fixture({ load: async () => structuredClone(stored), save: vi.fn() })
    await second.recovery.open(second.project.currentProject()!)
    second.documents.tabHost.acquire(second.documents.tabs().find(({ id }) => id === tab.id)!)
    expect(second.documents.tabState.current(tab.id)).toMatchObject({
      textScroll: { line: 7 },
      jsonForm: { scroll: 7 }
    })
    expect(left.size).toBe(0)
    await first.close()
    await second.close()
  })
  it('restores unsaved source, groups, active tabs and view state without writing files', async () => {
    const first = fixture()
    await first.recovery.open(first.project.currentProject()!)
    const a = first.documents.open({ path: 'a.ts', content: 'const a = 1', preview: false })
    await first.documents.getResource('a.ts')!.commit('const a: string = 1', { allowInvalid: true })
    const group = first.documents.createGroupBeside(first.documents.focusedGroupId(), 'after')!
    const b = first.documents.open({ path: 'b.ts', content: 'export const b = 2', preview: false })
    first.documents.tabState.getOrCreate(a.tab.id, {
      version: 1,
      create: () => ({ textSelection: { ranges: [{ anchor: 4, head: 4 }], main: 0 } })
    })
    first.documents.setActiveTab(group, b.tab.id)
    await first.recovery.checkpoint()
    const stored = first.snapshot()!
    expect(stored.drafts).toEqual([
      { kind: 'text', path: 'a.ts', source: 'const a: string = 1', baseline: 'const a = 1' }
    ])
    const second = fixture({ load: async () => structuredClone(stored), save: vi.fn() })
    await second.recovery.open(second.project.currentProject()!)
    expect(second.documents.getResource('a.ts')!.source.value).toBe('const a: string = 1')
    expect(second.documents.getResource('a.ts')!.dirty.value).toBe(true)
    expect(second.documents.getResource('a.ts')!.sourceConflict.value).toBe(false)
    expect(second.documents.groups()).toEqual(stored.groups)
    expect(second.documents.focusedGroupId()).toBe(group)
    expect(second.documents.activeTab()?.id).toBe(b.tab.id)
    expect(second.documents.tabState.snapshot()[a.tab.id]).toEqual(stored.viewStates[a.tab.id])
    second.documents.tabHost.acquire(second.documents.tabs().find(tab => tab.id === a.tab.id)!)
    expect(second.documents.tabState.current(a.tab.id)).toEqual(
      expect.objectContaining({ textSelection: expect.any(Object) })
    )
    expect(second.writeText).not.toHaveBeenCalled()
    await first.close()
    await second.close()
  })

  it.each([false, true])(
    'offers an explicit choice for recovered source conflicts (use disk: %s)',
    async useDisk => {
      const first = fixture()
      await first.recovery.open(first.project.currentProject()!)
      first.documents.open({ path: 'a.ts', content: 'const a = 1', preview: false })
      await first.documents.getResource('a.ts')!.commit('const a = 3', { allowInvalid: true })
      await first.recovery.checkpoint()
      const stored = first.snapshot()!
      const second = fixture({ load: async () => structuredClone(stored), save: vi.fn() })
      second.disk.set('a.ts', 'const a = 4')
      await second.recovery.open(second.project.currentProject()!)
      const resource = second.documents.getResource('a.ts')!
      expect(resource.source.value).toBe('const a = 3')
      expect(resource.sourceConflict.value).toBe(true)
      expect(resource.externalSourceText.value).toBe('const a = 4')
      await expect(resource.save()).resolves.toBe(false)
      expect(second.writeText).not.toHaveBeenCalled()
      expect(second.recovery.conflictChoices()).toEqual([{ path: 'a.ts', canUseDisk: true }])
      // Resolve against fresh storage, including an edit made since startup.
      second.disk.set('a.ts', 'const a = 6')
      await second.recovery.resolveConflict('a.ts', useDisk)
      expect(resource.sourceConflict.value).toBe(false)
      expect(resource.source.value).toBe(useDisk ? 'const a = 6' : 'const a = 3')
      expect(resource.dirty.value).toBe(!useDisk)
      if (!useDisk) {
        await expect(resource.save()).resolves.toBe(true)
        expect(second.disk.get('a.ts')).toBe('const a = 3')
      } else expect(second.writeText).not.toHaveBeenCalled()
      await first.close()
      await second.close()
    }
  )

  it('keeps edits made after the discard while it finishes', async () => {
    let edit: (() => Promise<unknown>) | undefined
    const test = fixture(undefined, async () => void (await edit?.()))
    await test.recovery.open(test.project.currentProject()!)
    for (const path of ['a.ts', 'b.ts']) {
      test.documents.open({ path, content: String(test.disk.get(path)), preview: false })
      await test.documents.getResource(path)!.commit('discarded', { allowInvalid: true })
    }
    const discarded = new DiscardedEdits(test.documents.unsavedWithin())
    edit = () => {
      edit = undefined
      return test.documents.getResource('b.ts')!.commit('typed', { allowInvalid: true })
    }
    await test.recovery.discard(discarded)
    expect(test.snapshot()!.drafts).toEqual([
      { kind: 'text', path: 'b.ts', source: 'typed', baseline: 'export const b = 2' }
    ])
    await test.close()
  })

  it('captures deferred binary encoding and removes explicitly discarded drafts', async () => {
    const test = fixture()
    await test.recovery.open(test.project.currentProject()!)
    const resource = createBinaryResource({
      identity: 'binary:asset.mcstructure',
      sourcePaths: ['asset.mcstructure'],
      decode: bytes => [...bytes],
      encode: value => Uint8Array.from(value),
      clone: value => [...value],
      encodeOnCommit: false
    })
    const handle = test.documents.resources.acquire(resource.identity, () => resource)
    await resource.load(new Uint8Array([1, 2]))
    await resource.commit([3, 4])
    expect(resource.bytes.value).toEqual(new Uint8Array([1, 2]))
    await test.recovery.checkpoint()
    expect(test.snapshot()!.drafts).toEqual([
      {
        kind: 'binary',
        path: 'asset.mcstructure',
        bytes: new Uint8Array([3, 4]),
        baseline: new Uint8Array([1, 2])
      }
    ])
    await test.recovery.discard(new DiscardedEdits(test.documents.unsavedWithin()))
    expect(test.snapshot()!.drafts).toEqual([])
    await test.recovery.resumeDiscarded()
    expect(test.snapshot()!.drafts[0]).toMatchObject({ bytes: new Uint8Array([3, 4]) })
    await resource.commit([5, 6])
    await test.recovery.checkpoint()
    expect(test.snapshot()!.drafts[0]).toMatchObject({ bytes: new Uint8Array([5, 6]) })
    handle.release()
    await test.close()
  })

  it('retains unbound binary drafts, failed reads, and the last successful snapshot after an encode failure', async () => {
    const first = fixture()
    await first.recovery.open(first.project.currentProject()!)
    first.documents.open({ path: 'a.ts', content: 'const a = 1', preview: false })
    await first.documents.getResource('a.ts')!.commit('const a = 9', { allowInvalid: true })
    await first.recovery.checkpoint()
    const stored = first.snapshot()!
    stored.drafts.push({
      kind: 'binary',
      path: 'missing.png',
      bytes: new Uint8Array([1]),
      baseline: null
    })
    const save = vi.fn()
    const second = fixture({ load: async () => structuredClone(stored), save })
    await second.recovery.open(second.project.currentProject()!)
    await second.recovery.checkpoint()
    expect(save.mock.calls.at(-1)![0].drafts).toContainEqual(stored.drafts[1])
    const broken = createBinaryResource({
      identity: 'binary:broken',
      sourcePaths: ['broken.png'],
      decode: bytes => bytes,
      encode: () => {
        throw new Error('encode failed')
      },
      clone: value => value.slice(),
      encodeOnCommit: false
    })
    const handle = second.documents.resources.acquire(broken.identity, () => broken)
    await broken.load(new Uint8Array([1]))
    await broken.commit(new Uint8Array([2]))
    const count = save.mock.calls.length
    await expect(second.recovery.checkpoint()).rejects.toThrow('encode failed')
    expect(save).toHaveBeenCalledTimes(count)
    handle.release()
    await first.close()
    await second.close()
    const unreadable = fixture({
      load: async () => {
        throw new Error('storage denied')
      },
      save
    })
    await unreadable.recovery.open(unreadable.project.currentProject()!)
    await unreadable.recovery.checkpoint()
    expect(unreadable.recovery.ready()).toBe(false)
    expect(save).toHaveBeenCalledTimes(count)
    await unreadable.close()
  })

  it('never writes a capture into a project selected while the previous read was in flight', async () => {
    let release!: () => void
    const save = vi.fn()
    const test = fixture({
      load: async () => {
        await new Promise<void>(resolve => {
          release = resolve
        })
        return null
      },
      save
    })
    const opening = test.recovery.open(test.project.currentProject()!)
    await whenSettled()
    test.project.select(() => ({
      ...test.project.currentProject()!,
      id: 'other',
      locationKey: '/other'
    }))
    release()
    await opening
    await test.recovery.checkpoint()
    expect(save).not.toHaveBeenCalled()
    expect(test.recovery.ready()).toBe(false)
    await test.close()
  })

  it('captures dirty binary resources and overlay baselines concurrently while preserving precedence', async () => {
    const test = fixture()
    test.disk.set('overlay-a.png', new Uint8Array([10]))
    test.disk.set('overlay-b.png', new Uint8Array([20]))
    let captureInFlight = 0
    let capturePeak = 0
    let readInFlight = 0
    let readPeak = 0
    const origReadBytes = test.project.currentProject()!.fs.readBytes
    vi.spyOn(test.project.currentProject()!.fs, 'readBytes').mockImplementation(async path => {
      readPeak = Math.max(readPeak, ++readInFlight)
      await new Promise(resolve => setTimeout(resolve, path === 'overlay-a.png' ? 10 : 2))
      try {
        return await origReadBytes(path)
      } finally {
        readInFlight--
      }
    })
    const makeResource = (path: string, delayMs: number, initial: number[], edited: number[]) => {
      const resource = createBinaryResource({
        identity: `binary:${path}`,
        sourcePaths: [path],
        decode: bytes => [...bytes],
        encode: value => Uint8Array.from(value),
        clone: value => [...value],
        encodeOnCommit: false
      })
      const origCapture = resource.captureDraft.bind(resource)
      resource.captureDraft = async () => {
        capturePeak = Math.max(capturePeak, ++captureInFlight)
        await new Promise(resolve => setTimeout(resolve, delayMs))
        try {
          return await origCapture()
        } finally {
          captureInFlight--
        }
      }
      return { resource, initial, edited }
    }
    const r1 = makeResource('first.mcstructure', 10, [1], [11])
    const r2 = makeResource('second.mcstructure', 2, [2], [22])
    const h1 = test.documents.resources.acquire(r1.resource.identity, () => r1.resource)
    const h2 = test.documents.resources.acquire(r2.resource.identity, () => r2.resource)
    try {
      await test.recovery.open(test.project.currentProject()!)
      await r1.resource.load(Uint8Array.from(r1.initial))
      await r1.resource.commit(r1.edited)
      await r2.resource.load(Uint8Array.from(r2.initial))
      await r2.resource.commit(r2.edited)
      // Overlay for first.mcstructure must be overridden by the resource draft.
      test.documents.controller.sources.set('first.mcstructure', new Uint8Array([99]))
      test.documents.controller.sources.set('overlay-a.png', new Uint8Array([110]))
      test.documents.controller.sources.set('overlay-b.png', new Uint8Array([120]))
      await test.recovery.checkpoint()
      expect(capturePeak).toBe(2)
      expect(readPeak).toBe(2)
      expect(test.snapshot()!.drafts).toEqual([
        {
          kind: 'binary',
          path: 'first.mcstructure',
          bytes: new Uint8Array([11]),
          baseline: new Uint8Array([1])
        },
        {
          kind: 'binary',
          path: 'second.mcstructure',
          bytes: new Uint8Array([22]),
          baseline: new Uint8Array([2])
        },
        {
          kind: 'binary',
          path: 'overlay-a.png',
          bytes: new Uint8Array([110]),
          baseline: new Uint8Array([10])
        },
        {
          kind: 'binary',
          path: 'overlay-b.png',
          bytes: new Uint8Array([120]),
          baseline: new Uint8Array([20])
        }
      ])
    } finally {
      h1.release()
      h2.release()
      await test.close()
    }
  })
})

it('keeps loose external documents, overlays, conflicts and layout out of project recovery', async () => {
  const test = fixture()
  const external = '__opened__/external/notes.json'
  const image = '__opened__/external/texture.png'
  const readText = vi.spyOn(test.project.currentProject()!.fs, 'readText')
  const readBytes = vi.spyOn(test.project.currentProject()!.fs, 'readBytes')
  try {
    await test.recovery.open(test.project.currentProject()!)
    const projectTab = test.documents.open({
      path: 'a.ts',
      content: 'const a = 1',
      preview: false
    }).tab
    await test.documents.getResource('a.ts')!.commit('project edit', { allowInvalid: true })
    const looseTab = test.documents.open({ path: external, content: '{}', preview: false }).tab
    const looseResource = test.documents.getResource(external)!
    await looseResource.commit('{"external":true}', { allowInvalid: true })
    await looseResource.applyExternal('{"diskChanged":true}')
    test.documents.controller.sources.set(image, new Uint8Array([1, 2]))
    test.documents.tabGroups.merge(projectTab.id, looseTab.id)
    await test.recovery.checkpoint()
    expect(test.snapshot()!.drafts).toEqual([
      { kind: 'text', path: 'a.ts', source: 'project edit', baseline: 'const a = 1' }
    ])
    expect(JSON.stringify(test.snapshot())).not.toContain('__opened__')
    expect(test.snapshot()!.groups.flatMap(group => group.tabIds)).toEqual([projectTab.id])
    expect(test.snapshot()!.groups[0]!.activeTabId).toBe(projectTab.id)
    expect(test.recovery.conflictPaths()).not.toContain(external)
    await test.recovery.resolveConflict(external, true)
    expect(looseResource.source.value).toBe('{"external":true}')
    expect(readText.mock.calls.some(([path]) => path.startsWith('__opened__/'))).toBe(false)
    expect(readBytes.mock.calls.some(([path]) => path.startsWith('__opened__/'))).toBe(false)
  } finally {
    await test.close()
  }
})

it('ignores older project journals containing loose external file drafts and tabs', async () => {
  const initial = fixture()
  let restored: ReturnType<typeof fixture> | undefined
  const external = '__opened__/external/notes.json'
  const image = '__opened__/external/texture.png'
  try {
    await initial.recovery.open(initial.project.currentProject()!)
    const projectTab = initial.documents.open({
      path: 'a.ts',
      content: 'const a = 1',
      preview: false
    }).tab
    await initial.documents.getResource('a.ts')!.commit('project edit', { allowInvalid: true })
    await initial.recovery.checkpoint()
    const snapshot = structuredClone(initial.snapshot()!)
    snapshot.documents.push({ id: 'loose-document', path: external })
    snapshot.tabs.push({
      id: 'loose-tab',
      kind: 'file',
      documentId: 'loose-document',
      path: external,
      title: 'notes.json',
      preview: false
    })
    snapshot.groups[0]!.tabIds.push('loose-tab')
    snapshot.groups[0]!.activeTabId = 'loose-tab'
    snapshot.drafts.push(
      { kind: 'text', path: external, source: '{"secret":true}', baseline: '{}' },
      { kind: 'binary', path: image, bytes: new Uint8Array([4, 5]), baseline: null }
    )
    const save = vi.fn()
    restored = fixture({ load: async () => structuredClone(snapshot), save })
    const readText = vi.spyOn(restored.project.currentProject()!.fs, 'readText')
    const readBytes = vi.spyOn(restored.project.currentProject()!.fs, 'readBytes')
    await restored.recovery.open(restored.project.currentProject()!)
    await restored.recovery.checkpoint()
    expect(restored.documents.tabs().map(tab => tab.id)).toEqual([projectTab.id])
    expect(restored.documents.getResource('a.ts')!.source.value).toBe('project edit')
    expect(restored.documents.getResource(external)).toBeUndefined()
    expect(restored.recovery.retainedPaths()).toEqual([])
    expect(readText.mock.calls.some(([path]) => path.startsWith('__opened__/'))).toBe(false)
    expect(readBytes.mock.calls.some(([path]) => path.startsWith('__opened__/'))).toBe(false)
    expect(JSON.stringify(save.mock.calls.at(-1)![0])).not.toContain('__opened__')
  } finally {
    await initial.close()
    await restored?.close()
  }
})
