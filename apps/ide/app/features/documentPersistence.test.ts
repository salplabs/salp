import { trackLifetimes } from '../../test/lifetimes'
import { createTestProjectWorkspace } from '../../test/projectWorkspace'
import { createSignal } from '@solidjs/signals'
import { createBinaryResource } from '~/workbench/resources/binaryResource'
import {
  createProjectDocumentResource,
  type DocumentResource
} from '~/workbench/resources/editorResources'
import { HostFailure, type DraftSource } from '@salplabs/ide-runtime/protocol'

import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  useIdeDocumentPersistence as createPersistence,
  type IdeDocumentPersistenceOptions
} from '~/composables/useIdeDocumentPersistence'
import { useIdeWorkspace } from '~/workbench/editor/useIdeWorkspace'
import { createFlowSession } from '~/features/flow/flowEditorDefinition'
import { createFlowTab } from './flow/flowContracts'
import { EditorResourceRegistry } from '~/workbench/resources/editorResourceStore'
import type { FlowResource } from '~/features/flow/flowEditorResource'
import { createResourceCollection } from '~/workbench/resources/resourceCollection'
import { acquireLinkedFiles } from '~/workbench/editor/linkedFiles'

const toastAdd = vi.hoisted(() => vi.fn())
vi.mock('~/composables/useToast', () => ({ useToast: () => ({ add: toastAdd }) }))

const newLifetime = trackLifetimes()
type HostCallbacks =
  | 'captureFileChangeNotifications'
  | 'emitAssetChange'
  | 'scheduleWatchBuild'
  | 'markProjectIndexDirty'
  | 'refreshProjectContext'

function useIdeDocumentPersistence(
  options: Omit<IdeDocumentPersistenceOptions, HostCallbacks> &
    Partial<Pick<IdeDocumentPersistenceOptions, HostCallbacks>>
) {
  const owner = newLifetime()
  const docs = options.documents
  // Partial document probes provide explicit canonical membership and activation queries.
  if (!docs.groupStore)
    Object.assign(docs, {
      groupStore: {
        getTab: (id: string) => docs.tabs().find(tab => tab.id === id),
        listTabs: () => docs.tabs()
      }
    })
  if (!docs.activationRevision)
    Object.assign(docs, { activationRevision: () => docs.controller.revision })
  return owner.run(() =>
    createPersistence({
      captureFileChangeNotifications: () => vi.fn(async () => {}),
      emitAssetChange: vi.fn(),
      scheduleWatchBuild: vi.fn(),
      markProjectIndexDirty: vi.fn(),
      refreshProjectContext: vi.fn(async () => {}),
      ...options
    })
  )
}

function exampleDocuments(resource: ReturnType<typeof documentProbe>) {
  return {
    controller: useIdeWorkspace().controller,
    tabs: createSignal([])[0],
    resources: { forPath: vi.fn(() => [resource]) },
    unsavedWithin: () => [],
    getByPath: vi.fn(() => ({ id: 'file-1', path: 'BP/example.json' })),
    getResource: vi.fn(() => resource),
    setSaving: vi.fn()
  } as never
}
/** A persistence probe keeps accepted document commands separate from UI settlement. */
function documentProbe(
  initial: Partial<{
    source: string
    revision: number
    sourceConflict: boolean
    dirty: boolean
  }> = {}
) {
  let current = { source: '', revision: 0, sourceConflict: false, dirty: false, ...initial }
  return {
    source: {
      get value() {
        return current.source
      }
    },
    revision: {
      get value() {
        return current.revision
      }
    },
    sourceConflict: {
      get value() {
        return current.sourceConflict
      }
    },
    dirty: {
      get value() {
        return current.dirty
      }
    },
    observeWrite: vi.fn(),
    snapshot: () => current,
    update: (next: Partial<typeof current>) => {
      current = { ...current, ...next }
    }
  }
}

describe('useIdeDocumentPersistence', () => {
  beforeEach(() => {
    toastAdd.mockClear()
  })

  it.each(['group', 'all', 'members'] as const)(
    'treats a %s close batch as one saved membership decision',
    async kind => {
      const documents = useIdeWorkspace()
      const tabs = ['a.ts', 'b.ts', 'c.ts'].map(
        path => documents.open({ path, content: 'saved', preview: false }).tab
      )
      documents.tabGroups.merge(tabs[0]!.id, tabs[1]!.id)
      documents.tabGroups.merge(tabs[2]!.id, tabs[0]!.id)
      const record = documents.tabGroups.groupForTab(tabs[0]!.id)!
      documents.tabGroups.linkSaved(record.id, 'bookmark')
      const changed = vi.fn()
      const stop = documents.tabGroups.onMembershipChange(changed)
      const notes = documents.open({ path: 'notes.ts', content: 'saved', preview: false }).tab
      const closing =
        kind === 'all' ? [...tabs, notes] : kind === 'members' ? tabs.slice(0, 2) : tabs
      const project = createTestProjectWorkspace({
        id: 'project',
        session: { applyChanges: vi.fn(async () => {}) }
      })
      const persistence = useIdeDocumentPersistence({
        writeFile: (_path, operation) => operation(),
        workspace: project as never,
        documents: documents as never,
        editor: () => null
      })
      persistence.onRequestCloseMany(
        closing.map(tab => ({ id: tab.id, path: tab.path, dirty: false }))
      )
      await vi.waitFor(() => expect(documents.tabs()).toHaveLength(4 - closing.length))
      if (kind === 'members') {
        expect(
          changed.mock.calls.at(-1)?.[0].tabs.map((tab: { path: string }) => tab.path)
        ).toEqual(['c.ts'])
      } else expect(changed).not.toHaveBeenCalled()
      stop()
      await documents.clear()
    }
  )

  it('checkpoints the released retained resource before completing Discard and Close', async () => {
    let tabs = [
      { id: 'structure-tab', kind: 'structure', path: 'BP/structures/recovered.mcstructure' }
    ]
    const resource = documentProbe({ dirty: true })
    let finishCheckpoint!: () => void
    const checkpointGate = new Promise<void>(resolve => {
      finishCheckpoint = resolve
    })
    let persisted: { openTabs: number; drafts: number } | null = null
    const closeFile = vi.fn(async () => {
      tabs = []
      resource.update({ dirty: false })
    })
    const persistence = useIdeDocumentPersistence({
      writeFile: (_path, operation) => operation(),
      workspace: createTestProjectWorkspace({
        id: 'structure-project',
        session: { applyChanges: vi.fn(async () => {}) }
      }) as never,
      documents: {
        controller: useIdeWorkspace().controller,
        tabs: () => tabs,
        getResource: () => undefined,
        unsavedWithin: () => []
      } as never,
      editor: createSignal({
        discardTab: vi.fn(async () => true),
        closeFile,
        isTabDirty: () => resource.snapshot().dirty
      })[0],
      afterCloseDecision: async () => {
        persisted = { openTabs: tabs.length, drafts: resource.snapshot().dirty ? 1 : 0 }
        await checkpointGate
      }
    })
    persistence.onRequestClose({
      id: 'structure-tab',
      path: 'BP/structures/recovered.mcstructure',
      dirty: true
    })
    await vi.waitFor(() => expect(persistence.closeConfirmOpen()).toBe(true))
    const discarding = persistence.discardAndCloseConfirm()
    await vi.waitFor(() => expect(closeFile).toHaveBeenCalledOnce())
    expect(persisted).toEqual({ openTabs: 0, drafts: 0 })
    expect(persistence.closeConfirmOpen()).toBe(true)
    finishCheckpoint()
    await discarding
    expect(persistence.closeConfirmOpen()).toBe(false)
  })

  it.each([false, true])(
    'keeps studio edits of an open file unsaved until Save (initially dirty: %s)',
    async initiallyDirty => {
      const path = 'BP/worldgen/template_pools/halls.json'
      const original = '{"weight":1}'
      const next = '{"weight":3}'
      let disk = original
      const documents = useIdeWorkspace()
      const writeText = vi.fn(async (_path: string, source: string) => {
        disk = source
      })
      const notifyWorkspaceFileChange = vi.fn(
        async (_path: string, _source: DraftSource | null) => {}
      )
      const persistence = useIdeDocumentPersistence({
        writeFile: (path, operation) => documents.controller.write(path, operation),
        workspace: createTestProjectWorkspace({
          id: 'jigsaw',
          session: { applyChanges: vi.fn(async () => ({ revision: 42 })) },
          fs: { exists: async () => true, readText: async () => disk, writeText }
        }) as never,
        documents: documents as never,
        editor: () => null,
        captureFileChangeNotifications: () => notifyWorkspaceFileChange
      })
      documents.resources.bindServices({
        readText: async () => disk,
        saveText: (path, content) => persistence.onSave({ path, content }),
        publishOverlay: (path, source, dirty) => persistence.onOverlay({ path, source, dirty })
      })
      documents.openInBackground({ path, content: original })
      const document = documents.getResource(path)!
      if (initiallyDirty) await document.commit('{"weight":2}')
      const handle = acquireLinkedFiles({
        tab: { id: 'studio' } as never,
        resources: documents.resources
      })
      try {
        expect(await handle.resource.edit([{ path, update: () => next }])).not.toBeNull()
        await persistence.flushOverlays()
        expect(document.source.value).toBe(next)
        expect(document.dirty.value).toBe(true)
        expect(disk).toBe(original)
        expect(writeText).not.toHaveBeenCalled()
        const last = notifyWorkspaceFileChange.mock.calls.at(-1)!
        expect([last[0], last[1]?.toString()]).toEqual([path, next])
        await handle.resource.save()
        expect(notifyWorkspaceFileChange).toHaveBeenLastCalledWith(path, next, { revision: 42 })
        expect(disk).toBe(next)
        expect(document.dirty.value).toBe(false)
        expect(toastAdd).not.toHaveBeenCalled()
      } finally {
        handle.release()
        documents.resources.clear()
      }
    }
  )

  it.each([false, true])(
    'stops resource Save All after a project changes during persistence (reject: %s)',
    async reject => {
      const documents = useIdeWorkspace()
      const report = vi.spyOn(console, 'error').mockImplementation(() => {})
      const failure = new Error('Old project closed')
      const releases: Array<() => void> = []
      const writeText = vi.fn(
        (path: string) =>
          new Promise<void>((resolve, fail) => {
            releases.push(() => (reject && path === 'file-0.json' ? fail(failure) : resolve()))
          })
      )
      const applyChanges = vi.fn(async () => {})
      const project = createTestProjectWorkspace({
        id: 'old',
        session: { applyChanges },
        fs: {
          writeText,
          readText: async () => '{}'
        }
      })
      const scheduleWatchBuild = vi.fn()
      const persistence = useIdeDocumentPersistence({
        writeFile: (path, operation) => documents.controller.write(path, operation),
        workspace: project as never,
        documents: documents as never,
        editor: () => null,
        scheduleWatchBuild
      })
      // Open first, then bind persistence, as the application does.
      // Exceed SAVE_ALL_CONCURRENCY (8) so file-8.json stays queued behind the active batch.
      for (let index = 0; index < 9; index++) {
        const path = `file-${index}.json`
        documents.openInBackground({ path, content: '{}' })
        await documents.getResource(path)!.commit('{"edited":true}')
      }
      documents.resources.bindServices({
        saveText: (path, content) => persistence.onSave({ path, content })
      })
      const saving = documents.saveAll()
      await vi.waitFor(() => expect(writeText).toHaveBeenCalledTimes(8))
      project.select(() => ({
        ...project.currentProject(),
        id: 'new',
        session: { applyChanges: vi.fn(async () => {}) }
      }))
      documents.controller.reset()
      releases.splice(0).forEach(release => release())
      await expect(saving).rejects.toThrow('Workspace operation is stale')
      expect(writeText).toHaveBeenCalledTimes(8)
      expect(writeText).not.toHaveBeenCalledWith('file-8.json', expect.anything())
      expect(applyChanges).not.toHaveBeenCalled()
      expect(scheduleWatchBuild).not.toHaveBeenCalled()
      expect(toastAdd).not.toHaveBeenCalled()
      if (reject)
        expect(report).toHaveBeenCalledExactlyOnceWith(
          '[salp] Retired project save failed',
          failure
        )
      else expect(report).not.toHaveBeenCalled()
      report.mockRestore()
    }
  )

  it.each([
    {
      error: new HostFailure({
        code: 'permission-denied',
        message: 'Project closed by access policy',
        paths: [],
        causes: []
      }),
      report: true
    },
    {
      error: new HostFailure({
        code: 'internal',
        message: 'Cancelled rollback failed',
        paths: [],
        causes: []
      }),
      report: true
    },
    { error: new Error('Workspace closed unexpectedly'), report: true },
    {
      error: new HostFailure({ code: 'closed', message: '終了', paths: [], causes: [] }),
      report: false
    },
    {
      error: new HostFailure({ code: 'cancelled', message: '中止', paths: [], causes: [] }),
      report: false
    },
    { error: new DOMException('中止', 'AbortError'), report: false }
  ])(
    'classifies overlay failures by code ($error.message, report: $report)',
    async ({ error, report }) => {
      const applyChanges = vi.fn().mockRejectedValueOnce(error).mockResolvedValue(undefined)
      const notifyWorkspaceFileChange = vi.fn(async () => {})
      const persistence = useIdeDocumentPersistence({
        writeFile: (_path, operation) => operation(),
        workspace: createTestProjectWorkspace({
          id: 'project',
          session: { applyChanges }
        }) as never,
        documents: { controller: useIdeWorkspace().controller, tabs: createSignal([])[0] } as never,
        editor: () => null,
        captureFileChangeNotifications: () => notifyWorkspaceFileChange
      })
      persistence.onOverlay({ path: 'BP/example.json', source: 'first' })
      await expect(persistence.flushOverlays()).rejects.toBe(error)
      await Promise.resolve()
      expect(toastAdd).toHaveBeenCalledTimes(report ? 1 : 0)
      if (report) {
        expect(toastAdd).toHaveBeenCalledWith(
          expect.objectContaining({
            title: 'Could not apply editor overlay',
            description: error.message
          })
        )
      }
      expect(notifyWorkspaceFileChange).not.toHaveBeenCalled()
      persistence.onOverlay({ path: 'BP/example.json', source: 'retry' })
      await persistence.flushOverlays()
      expect(notifyWorkspaceFileChange).toHaveBeenCalledWith('BP/example.json', 'retry', {
        overlay: true
      })
    }
  )

  it('does not apply queued overlays to a replacement project session', async () => {
    let releaseOldOverlay: (() => void) | undefined
    let markOldOverlayStarted: (() => void) | undefined
    const oldOverlayStarted = new Promise<void>(resolve => {
      markOldOverlayStarted = resolve
    })
    const oldSession = {
      applyChanges: vi.fn(async (changes: Array<{ source: string }>) => {
        markOldOverlayStarted?.()
        await new Promise<void>(resolve => {
          releaseOldOverlay = resolve
        })
        return changes
      })
    }
    const nextSession = {
      applyChanges: vi.fn(async (changes: Array<{ source: string }>) => changes)
    }

    const project = createTestProjectWorkspace({ id: 'old-project', session: oldSession })
    const projectListeners = new Set<() => void>()
    const workspace = {
      ...project,
      subscribeProjectChange: (listener: () => void) => {
        projectListeners.add(listener)
        return () => {
          projectListeners.delete(listener)
        }
      }
    }
    const notifyWorkspaceFileChange = vi.fn(async () => undefined)
    const persistence = useIdeDocumentPersistence({
      writeFile: (_path, operation) => operation(),
      workspace: workspace as never,
      documents: { controller: useIdeWorkspace().controller, tabs: createSignal([])[0] } as never,
      editor: () => null,
      captureFileChangeNotifications: () => notifyWorkspaceFileChange
    })

    persistence.onOverlay({ path: 'BP/example.json', source: 'old-1' })
    await oldOverlayStarted
    persistence.onOverlay({ path: 'BP/example.json', source: 'old-2' })

    project.select(() => ({ id: 'next-project', session: nextSession }))
    for (const listener of projectListeners) listener()
    persistence.onOverlay({ path: 'BP/example.json', source: 'next-1' })
    await vi.waitFor(() => expect(nextSession.applyChanges).toHaveBeenCalledTimes(1))

    releaseOldOverlay?.()
    await vi.waitFor(() => expect(notifyWorkspaceFileChange).toHaveBeenCalledTimes(1))

    expect(oldSession.applyChanges.mock.calls.map(([changes]) => changes[0]?.source)).toEqual([
      'old-1'
    ])
    expect(nextSession.applyChanges.mock.calls.map(([changes]) => changes[0]?.source)).toEqual([
      'next-1'
    ])
    expect(notifyWorkspaceFileChange).toHaveBeenCalledWith('BP/example.json', 'next-1', {
      overlay: true
    })
  })

  it('clears the build-session overlay when a dirty text tab is discarded', async () => {
    const applyChanges = vi.fn(async (changes: unknown[]) => changes)
    const session = { applyChanges }
    const resource = {
      ...documentProbe({ source: 'edited', dirty: true }),
      load: vi.fn(async () => true)
    }
    const closeFile = vi.fn()
    const documents = {
      controller: useIdeWorkspace().controller,
      tabs: createSignal([{ id: 'tab-1', kind: 'file', path: 'BP/example.json' }])[0],
      getResource: vi.fn(() => resource),
      unsavedWithin: () => []
    }
    const project = createTestProjectWorkspace({
      id: 'project',
      session,
      fs: {
        readText: vi.fn(async () => '{"canonical":true}')
      }
    })
    const notifyWorkspaceFileChange = vi.fn(async () => undefined)
    const persistence = useIdeDocumentPersistence({
      writeFile: (_path, operation) => operation(),
      workspace: project as never,
      documents: documents as never,
      editor: createSignal({
        discardTab: vi.fn(async () => {
          resource.update({ dirty: false, source: '{"canonical":true}' })
          persistence.onOverlay({
            path: 'BP/example.json',
            source: resource.snapshot().source,
            dirty: false
          })
          return true
        }),
        hasExclusiveDirtyResources: vi.fn(() => true),
        closeFile
      })[0],
      captureFileChangeNotifications: () => notifyWorkspaceFileChange
    })

    persistence.onRequestClose({ id: 'tab-1', path: 'BP/example.json', dirty: true })
    await persistence.discardAndCloseConfirm()

    expect(resource.load).not.toHaveBeenCalled()
    expect(project.currentProject().fs.readText).not.toHaveBeenCalled()
    expect(applyChanges).toHaveBeenCalledWith([{ path: 'BP/example.json', kind: 'upsert' }])
    expect(notifyWorkspaceFileChange).toHaveBeenCalledWith(
      'BP/example.json',
      '{"canonical":true}',
      { overlay: true }
    )
    expect(closeFile).toHaveBeenCalledWith('tab-1')
  })

  it('keeps a discarded tab open after host restoration fails and retries through its resource', async () => {
    const applyChanges = vi.fn(async () => {})
    const closeFile = vi.fn()
    const readText = vi.fn(async () => '1')
    const persistence = useIdeDocumentPersistence({
      writeFile: (_path, operation) => operation(),
      workspace: createTestProjectWorkspace({
        id: 'project',
        session: { applyChanges },
        fs: { readText }
      }) as never,
      documents: {
        controller: useIdeWorkspace().controller,
        tabs: createSignal([{ id: 'tab', kind: 'file', path: 'a.json' }])[0],
        getResource: () => resource,
        unsavedWithin: () => []
      } as never,
      editor: createSignal({
        discardTab: async () => {
          await resource.revert()
          return !resource.dirty.value
        },
        hasExclusiveDirtyResources: () => resource.dirty.value,
        closeFile
      })[0]
    })
    const resource: DocumentResource = createProjectDocumentResource({
      identity: 'a.json',
      path: 'a.json',
      initialSource: '1',
      services: {
        readExternalText: readText,
        publishOverlay: (path, source, dirty) => persistence.onOverlay({ path, source, dirty })
      }
    })
    await resource.commit('2')
    applyChanges.mockRejectedValueOnce(new Error('Restoration failed'))
    persistence.onRequestClose({ id: 'tab', path: 'a.json', dirty: true })
    await persistence.discardAndCloseConfirm()
    expect(closeFile).not.toHaveBeenCalled()
    expect(resource.dirty.value).toBe(true)
    expect(persistence.closeConfirmOpen()).toBe(true)
    await persistence.discardAndCloseConfirm()
    expect(closeFile).toHaveBeenCalledOnce()
    expect(resource.dirty.value).toBe(false)
    expect(applyChanges).toHaveBeenLastCalledWith([{ path: 'a.json', kind: 'upsert' }])
    resource.dispose()
  })

  it.each(['save', 'discard'] as const)(
    'does not close a replacement project tab after a delayed %s',
    async operation => {
      let finish!: (result: boolean) => void
      const pending = new Promise<boolean>(resolve => {
        finish = resolve
      })
      const closeFile = vi.fn()
      const project = createTestProjectWorkspace({
        id: 'old',
        session: { applyChanges: vi.fn(async () => {}) }
      })
      const persistence = useIdeDocumentPersistence({
        writeFile: (_path, work) => work(),
        workspace: project as never,
        documents: {
          controller: useIdeWorkspace().controller,
          tabs: createSignal([{ id: 'tab', kind: 'file', path: 'a.json' }])[0],
          getResource: () => documentProbe({ dirty: true }),
          unsavedWithin: () => []
        } as never,
        editor: createSignal({ saveTab: () => pending, discardTab: () => pending, closeFile })[0]
      })
      persistence.onRequestClose({ id: 'tab', path: 'a.json', dirty: true })
      const closing =
        operation === 'save'
          ? persistence.saveAndCloseConfirm()
          : persistence.discardAndCloseConfirm()
      await Promise.resolve()
      project.select(() => ({ id: 'next', session: { applyChanges: vi.fn(async () => {}) } }))
      finish(true)
      await closing
      expect(closeFile).not.toHaveBeenCalled()
      expect(persistence.closeConfirmPayload()).toBeNull()
      expect(persistence.closeConfirmOpen()).toBe(false)
    }
  )

  it.each([
    { saved: true, dirty: true },
    { saved: false, dirty: false }
  ])(
    'closes after saving only when no exclusive edits remain ($saved / $dirty)',
    async ({ saved, dirty }) => {
      const closeFile = vi.fn()
      const resource = documentProbe({ dirty: true })
      const saveTab = vi.fn(async () => saved)
      const persistence = useIdeDocumentPersistence({
        writeFile: (_path, work) => work(),
        workspace: createTestProjectWorkspace({
          id: 'project',
          session: { applyChanges: vi.fn(async () => {}) }
        }) as never,
        documents: {
          controller: useIdeWorkspace().controller,
          tabs: createSignal([{ id: 'tab', kind: 'file', path: 'a.json' }])[0],
          getResource: () => resource,
          unsavedWithin: () => []
        } as never,
        editor: createSignal({
          saveTab,
          hasExclusiveDirtyResources: () => resource.snapshot().dirty,
          closeFile
        })[0]
      })
      persistence.onRequestClose({ id: 'tab', path: 'a.json', dirty: true })
      resource.update({ dirty })
      await persistence.saveAndCloseConfirm()
      expect(saveTab).toHaveBeenCalledOnce()
      expect(closeFile).toHaveBeenCalledTimes(dirty ? 0 : 1)
      expect(persistence.closeConfirmOpen()).toBe(dirty)
    }
  )

  it('closes a shared dirty tab without discarding sibling edits', async () => {
    const resource = {
      ...documentProbe({ source: 'edited', dirty: true }),
      load: vi.fn(async () => true)
    }
    const closeFile = vi.fn()
    const discardTab = vi.fn(async () => true)
    const documents = {
      controller: useIdeWorkspace().controller,
      tabs: createSignal([
        { id: 'tab-1', kind: 'file', path: 'BP/shared.json' },
        { id: 'tab-2', kind: 'file', path: 'BP/shared.json' }
      ])[0],
      getResource: vi.fn(() => resource)
    }
    const persistence = useIdeDocumentPersistence({
      writeFile: (_path, operation) => operation(),
      workspace: createTestProjectWorkspace({
        id: 'project',
        session: { applyChanges: vi.fn(async (changes: unknown[]) => changes) },
        fs: { readText: vi.fn(async () => '{"canonical":true}') }
      }) as never,
      documents: documents as never,
      editor: createSignal({
        discardTab,
        hasExclusiveDirtyResources: vi.fn(() => false),
        isTabDirty: vi.fn(() => true),
        closeFile
      })[0]
    })

    persistence.onRequestClose({ id: 'tab-1', path: 'BP/shared.json', dirty: true })
    await vi.waitFor(() => expect(closeFile).toHaveBeenCalledWith('tab-1'))

    expect(persistence.closeConfirmOpen()).toBe(false)
    expect(discardTab).not.toHaveBeenCalled()
    expect(resource.load).not.toHaveBeenCalled()
    expect(resource.snapshot().dirty).toBe(true)
  })

  it('keeps an overlay-only document open when its external file is missing', async () => {
    const closeFile = vi.fn()
    const documents = {
      controller: useIdeWorkspace().controller,
      tabs: createSignal([{ id: 'tab-1', kind: 'file', path: 'BP/new.json' }])[0],
      getResource: vi.fn(() => documentProbe({ dirty: true })),
      unsavedWithin: () => []
    }
    const project = createTestProjectWorkspace({
      id: 'project',
      session: { applyChanges: vi.fn(async (changes: unknown[]) => changes) },
      fs: {
        readText: vi.fn(async (): Promise<string> => {
          throw new Error('missing')
        })
      }
    })
    const persistence = useIdeDocumentPersistence({
      writeFile: (_path, operation) => operation(),
      workspace: project as never,
      documents: documents as never,
      editor: createSignal({
        discardTab: vi.fn(async () => false),
        closeFile
      })[0]
    })

    persistence.onRequestClose({ id: 'tab-1', path: 'BP/new.json', dirty: true })
    await persistence.discardAndCloseConfirm()

    expect(closeFile).not.toHaveBeenCalled()
    expect(persistence.closeConfirmPayload()).toEqual({ id: 'tab-1', path: 'BP/new.json' })
  })

  it('flushes debounced visual edits before deciding a tab is clean', async () => {
    const resource = documentProbe()
    const closeFile = vi.fn()
    const flushTab = vi.fn(async () => {
      resource.update({ dirty: true })
    })
    const documents = {
      controller: useIdeWorkspace().controller,
      tabs: createSignal([
        { id: 'tab-1', kind: 'structure', path: 'BP/structures/house.mcstructure' }
      ])[0],
      getResource: vi.fn(() => resource)
    }
    const persistence = useIdeDocumentPersistence({
      writeFile: (_path, operation) => operation(),
      workspace: createTestProjectWorkspace(null) as never,
      documents: documents as never,
      editor: createSignal({ flushTab, closeFile })[0]
    })

    persistence.onRequestClose({
      id: 'tab-1',
      path: 'BP/structures/house.mcstructure',
      dirty: false
    })
    await vi.waitFor(() =>
      expect(persistence.closeConfirmPayload()).toEqual({
        id: 'tab-1',
        path: 'BP/structures/house.mcstructure'
      })
    )

    expect(flushTab).toHaveBeenCalledWith('tab-1')
    expect(closeFile).not.toHaveBeenCalled()
  })

  it('keeps a Flow tab dirty when only its layout sidecar changed', async () => {
    const closeFile = vi.fn()
    const documents = {
      controller: useIdeWorkspace().controller,
      tabs: createSignal([{ id: 'flow-tab', kind: 'flow', path: 'BP/entities/demo.json' }])[0],
      getResource: vi.fn(() => documentProbe())
    }
    const persistence = useIdeDocumentPersistence({
      writeFile: (_path, operation) => operation(),
      workspace: createTestProjectWorkspace(null) as never,
      documents: documents as never,
      editor: createSignal({ closeFile })[0]
    })

    persistence.onRequestClose({ id: 'flow-tab', path: 'BP/entities/demo.json', dirty: true })
    await vi.waitFor(() =>
      expect(persistence.closeConfirmPayload()).toEqual({
        id: 'flow-tab',
        path: 'BP/entities/demo.json'
      })
    )

    expect(closeFile).not.toHaveBeenCalled()
  })

  it('checks the editor tab after flushing secondary resources', async () => {
    const closeFile = vi.fn()
    const flushTab = vi.fn(async () => undefined)
    const documents = {
      controller: useIdeWorkspace().controller,
      tabs: createSignal([{ id: 'flow-tab', kind: 'flow', path: 'BP/entities/demo.json' }])[0],
      getResource: vi.fn(() => documentProbe())
    }
    const persistence = useIdeDocumentPersistence({
      writeFile: (_path, operation) => operation(),
      workspace: createTestProjectWorkspace(null) as never,
      documents: documents as never,
      editor: createSignal({ flushTab, isTabDirty: () => true, closeFile })[0]
    })

    persistence.onRequestClose({ id: 'flow-tab', path: 'BP/entities/demo.json', dirty: false })
    await vi.waitFor(() =>
      expect(persistence.closeConfirmPayload()).toEqual({
        id: 'flow-tab',
        path: 'BP/entities/demo.json'
      })
    )

    expect(flushTab).toHaveBeenCalledWith('flow-tab')
    expect(closeFile).not.toHaveBeenCalled()
  })

  it('closes a discarded binary structure without reading it as UTF-8 text', async () => {
    const closeFile = vi.fn()
    const readText = vi.fn(async () => {
      throw new Error('file is not valid UTF-8')
    })
    const documents = {
      controller: useIdeWorkspace().controller,
      tabs: createSignal([
        {
          id: 'tab-1',
          kind: 'structure',
          path: 'BP/structures/house.mcstructure'
        }
      ])[0],
      getResource: vi.fn(() => documentProbe({ dirty: true })),
      unsavedWithin: () => []
    }
    const project = createTestProjectWorkspace({
      id: 'project',
      session: { applyChanges: vi.fn() },
      fs: { readText }
    })
    const persistence = useIdeDocumentPersistence({
      writeFile: (_path, operation) => operation(),
      workspace: project as never,
      documents: documents as never,
      editor: createSignal({
        discardTab: vi.fn(async () => true),
        closeFile
      })[0]
    })

    persistence.onRequestClose({
      id: 'tab-1',
      path: 'BP/structures/house.mcstructure',
      dirty: true
    })
    await persistence.discardAndCloseConfirm()

    expect(readText).not.toHaveBeenCalled()
    expect(closeFile).toHaveBeenCalledWith('tab-1')
  })

  it('publishes a clean overlay as an upsert instead of retaining a stale overlay', async () => {
    const applyChanges = vi.fn(async (changes: unknown[]) => changes)
    const persistence = useIdeDocumentPersistence({
      writeFile: (_path, operation) => operation(),
      workspace: createTestProjectWorkspace({ id: 'project', session: { applyChanges } }) as never,
      documents: { controller: useIdeWorkspace().controller, tabs: createSignal([])[0] } as never,
      editor: () => null
    })

    persistence.onOverlay({ path: 'BP/example.json', source: '{"clean":true}', dirty: false })
    await vi.waitFor(() => expect(applyChanges).toHaveBeenCalledOnce())

    expect(applyChanges).toHaveBeenCalledWith([{ path: 'BP/example.json', kind: 'upsert' }])
  })

  it('serializes a pending text overlay before saving the same session', async () => {
    let releaseOverlay: (() => void) | undefined
    let markOverlayStarted: (() => void) | undefined
    const overlayStarted = new Promise<void>(resolve => {
      markOverlayStarted = resolve
    })
    const applyChanges = vi.fn(async (changes: Array<{ kind: string }>) => {
      if (changes[0]?.kind !== 'overlay') return { revision: 2 }
      markOverlayStarted?.()
      await new Promise<void>(resolve => {
        releaseOverlay = resolve
      })
      return { revision: 1 }
    })
    const resource = {
      ...documentProbe({ source: '{"edited":true}', revision: 1, dirty: true }),
      markClean: vi.fn(() => {
        resource.update({ dirty: false })
      })
    }
    const persistence = useIdeDocumentPersistence({
      writeFile: (_path, operation) => operation(),
      workspace: createTestProjectWorkspace({
        id: 'project',
        session: { applyChanges },
        fs: { exists: async () => true, writeText: vi.fn(async () => undefined) }
      }) as never,
      documents: exampleDocuments(resource),
      editor: () => null
    })

    persistence.onOverlay({ path: 'BP/example.json', source: '{"edited":true}' })
    await overlayStarted

    const save = persistence.onSave({ path: 'BP/example.json', content: '{"edited":true}' })
    await Promise.resolve()
    expect(applyChanges).toHaveBeenCalledTimes(1)

    releaseOverlay?.()
    await expect(save).resolves.toBe(true)
    expect(applyChanges.mock.calls.map(([changes]) => changes[0]?.kind)).toEqual([
      'overlay',
      'upsert'
    ])
    expect(toastAdd).not.toHaveBeenCalled()
  })

  it('turns map-shaped session errors into readable save feedback', async () => {
    const resource = {
      ...documentProbe({ source: '{"edited":true}', revision: 1, dirty: true }),
      markClean: vi.fn()
    }
    const persistence = useIdeDocumentPersistence({
      writeFile: (_path, operation) => operation(),
      workspace: createTestProjectWorkspace({
        id: 'project',
        session: {
          applyChanges: vi.fn(async () => {
            throw new Map([['message', 'parser rejected the document']])
          })
        },
        fs: { exists: async () => true, writeText: vi.fn(async () => undefined) }
      }) as never,
      documents: exampleDocuments(resource),
      editor: () => null
    })

    await expect(
      persistence.onSave({
        path: 'BP/example.json',
        content: '{"edited":true}'
      })
    ).resolves.toBe(false)

    expect(toastAdd).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Save failed',
        description: 'message: parser rejected the document'
      })
    )
  })
})

describe('retired binary save completion', () => {
  it.each([false, true])(
    'drains accepted image storage and preserves failure diagnostics without marking the next source clean (failure: %s)',
    async fails => {
      const documents = useIdeWorkspace()
      const report = vi.spyOn(console, 'error').mockImplementation(() => {})
      toastAdd.mockClear()
      let resolve!: () => void, reject!: (error: Error) => void
      const writeBytes = vi.fn(
        () =>
          new Promise<void>((done, fail) => {
            resolve = done
            reject = fail
          })
      )
      const applyChanges = vi.fn(async () => {})
      const emitAssetChange = vi.fn()
      const persistence = useIdeDocumentPersistence({
        writeFile: (path, operation) => documents.controller.write(path, operation),
        workspace: createTestProjectWorkspace({
          id: 'old',
          session: { applyChanges },
          fs: { exists: async () => true, writeBytes }
        }) as never,
        documents: documents as never,
        editor: () => null,
        emitAssetChange
      })
      try {
        const failure = new Error('Image storage disconnected')
        let settled = false
        const saving = persistence.onSaveImage({ path: 'a.png', bytes: new Uint8Array([1]) })
        void saving.then(() => {
          settled = true
        })
        await vi.waitFor(() => expect(writeBytes).toHaveBeenCalledOnce())
        documents.controller.reset()
        documents.controller.sources.set('a.png', new Uint8Array([2]))
        await Promise.resolve()
        expect(settled).toBe(false)
        if (fails) reject(failure)
        else resolve()
        await expect(saving).resolves.toBe(false)
        expect(documents.controller.sources.capture()).toEqual([
          { path: 'a.png', kind: 'binary-overlay', bytes: new Uint8Array([2]) }
        ])
        expect(applyChanges).not.toHaveBeenCalled()
        expect(emitAssetChange).not.toHaveBeenCalled()
        expect(toastAdd).not.toHaveBeenCalled()
        if (fails)
          expect(report).toHaveBeenCalledExactlyOnceWith(
            '[salp] Retired project save failed',
            failure
          )
        else expect(report).not.toHaveBeenCalled()
      } finally {
        report.mockRestore()
        await documents.clear()
      }
    }
  )
})

describe('save completion ownership', () => {
  it('protects Undo after a physical write overtaken by an edit', async () => {
    const path = 'example.txt'
    let disk = 'initial'
    const documents = useIdeWorkspace()
    const started = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const persistence = useIdeDocumentPersistence({
      writeFile: (path, operation) => documents.controller.write(path, operation),
      workspace: createTestProjectWorkspace({
        id: 'editor',
        session: { applyChanges: vi.fn(async () => {}) },
        fs: {
          exists: async () => true,
          readText: async () => disk,
          writeText: async (_path: string, text: string) => {
            started.resolve()
            await finish.promise
            disk = text
          }
        }
      }) as never,
      documents: documents as never,
      editor: () => null
    })
    documents.resources.bindServices({
      saveText: (path, content) => persistence.onSave({ path, content })
    })
    documents.openInBackground({ path, content: disk })
    const document = documents.getResource(path)!
    await document.commit('written', { allowInvalid: true })
    const save = document.save()
    await started.promise
    await document.commit('edited', { allowInvalid: true })
    finish.resolve()
    await expect(save).rejects.toThrow('Could not save example.txt')
    expect(disk).toBe('written')
    expect(await document.undo()).toBe(true)
    expect(await document.undo()).toBe(true)
    expect(document.source.value).toBe('initial')
    expect(document.dirty.value).toBe(true)
    expect(await document.applyExternal('later')).toBe('conflict')
    await documents.clear()
  })

  it.each(['project', 'resource', 'revision', 'conflict'] as const)(
    'does not acknowledge a replaced %s',
    async change => {
      let finish!: () => void
      const writeText = vi.fn(
        () =>
          new Promise<void>(resolve => {
            finish = resolve
          })
      )
      const applyChanges = vi.fn(async () => {})
      const project = createTestProjectWorkspace({
        id: 'old',
        session: { applyChanges },
        fs: { writeText }
      })
      const original = {
        ...documentProbe({ source: 'saved', revision: 1, dirty: true }),
        markClean: vi.fn()
      }
      let resource = original
      const notifyWorkspaceFileChange = vi.fn(async () => {})
      const persistence = useIdeDocumentPersistence({
        writeFile: (_path, operation) => operation(),
        workspace: project as never,
        documents: {
          controller: useIdeWorkspace().controller,
          getResource: () => resource,
          getByPath: () => ({ id: 'file' }),
          setSaving: vi.fn(),
          tabs: createSignal([])[0]
        } as never,
        editor: () => null,
        captureFileChangeNotifications: () => notifyWorkspaceFileChange
      })
      const save = persistence.onSave({ path: 'file.json', content: 'saved' })
      await vi.waitFor(() => expect(writeText).toHaveBeenCalledOnce())
      if (change === 'project')
        project.select(() => ({
          ...project.currentProject(),
          id: 'next',
          session: { applyChanges: vi.fn() }
        }))
      if (change === 'resource') resource = { ...original, markClean: vi.fn() }
      if (change === 'conflict') original.update({ sourceConflict: true })
      if (change === 'revision') original.update({ revision: original.snapshot().revision + 1 }) // Edit followed by undo can restore identical text.
      finish()
      await expect(save).resolves.toBe(false)
      expect(original.markClean).not.toHaveBeenCalled()
      expect(resource.markClean).not.toHaveBeenCalled()
      if (change === 'project') {
        expect(applyChanges).not.toHaveBeenCalled()
        expect(notifyWorkspaceFileChange).not.toHaveBeenCalled()
      }
    }
  )
})

it('saves a binary transaction admitted before its native publication settles', async () => {
  const documents = useIdeWorkspace()
  const path = 'RP/textures/transaction.png'
  const handle = documents.resources.acquire('binary:transaction', () =>
    createBinaryResource({
      identity: 'binary:transaction',
      sourcePaths: [path],
      decode: bytes => bytes.slice(),
      encode: value => value.slice(),
      clone: value => value.slice()
    })
  )
  const resource = handle.resource
  await resource.load(new Uint8Array([1]))
  // A studio collection holding the file must not count as saved with it.
  const markClean = vi.fn()
  const studio = documents.resources.acquire('studio', () => ({
    ...createResourceCollection(
      'studio',
      () => [resource],
      () => {}
    ),
    markClean
  }))
  const writeBytes = vi.fn(async () => {})
  const applyChanges = vi.fn(async () => {})
  const persistence = useIdeDocumentPersistence({
    writeFile: (_path, operation) => operation(),
    workspace: createTestProjectWorkspace({
      id: 'binary',
      session: { applyChanges },
      fs: {
        exists: async () => true,
        writeBytes
      }
    }) as never,
    documents: documents as never,
    editor: () => null
  })
  const bytes = new Uint8Array([2])
  const previousRevision = resource.snapshot().revision
  expect(resource.stageValue(bytes, previousRevision, resource.createTransaction())).toBe(true)
  // Transaction staging is an immediate command; native consumers settle afterward.
  expect(resource.snapshot().revision).toBe(previousRevision + 1)
  expect(await persistence.onSaveImage({ path, bytes })).toBe(true)
  expect(writeBytes).toHaveBeenCalledWith(path, bytes)
  expect(resource.snapshot().dirty).toBe(false)
  expect(markClean).not.toHaveBeenCalled()
  expect(applyChanges).toHaveBeenCalledWith([{ path, kind: 'upsert' }])
  studio.release()
  handle.release()
  await documents.clear()
})

it('publishes copied binary overlays to the build session and clears them on discard', async () => {
  const applyChanges = vi.fn(async () => {})
  const persistence = useIdeDocumentPersistence({
    writeFile: (_path, operation) => operation(),
    workspace: createTestProjectWorkspace({ id: 'binary', session: { applyChanges } }) as never,
    documents: { controller: useIdeWorkspace().controller, tabs: createSignal([])[0] } as never,
    editor: () => null
  })
  const bytes = new Uint8Array([255, 1])
  persistence.onImageOverlay({ path: 'RP/a.png', bytes, dirty: true })
  bytes[0] = 0
  await vi.waitFor(() =>
    expect(applyChanges).toHaveBeenCalledWith([
      { path: 'RP/a.png', kind: 'binary-overlay', bytes: [255, 1] }
    ])
  )
  persistence.onImageOverlay({ path: 'RP/a.png', bytes, dirty: false })
  await vi.waitFor(() =>
    expect(applyChanges).toHaveBeenLastCalledWith([{ path: 'RP/a.png', kind: 'upsert' }])
  )
})

describe('Flow first sidecar persistence', () => {
  it.each([false, true])(
    'saves the first Flow sidecar without overwriting a newly appeared file: %s',
    async externalAppeared => {
      const sourcePath = 'BP/entities/demo.json'
      const layoutPath = 'salp/flow-layouts.json'
      const createDirectory = vi.fn(async () => {})
      const disk = new Map([[sourcePath, '{"minecraft:entity":{"components":{}}}']])
      const readText = vi.fn(async (path: string) => {
        if (!disk.has(path)) throw new DOMException('Opaque missing file detail', 'NotFoundError')
        return disk.get(path)!
      })
      const writeText = vi.fn(async (path: string, value: string) => {
        disk.set(path, value)
      })
      const resources = new EditorResourceRegistry({
        parseJsonc: source => JSON.parse(source),
        readExternalText: readText,
        saveText: (path, source) => persistence.onSave({ path, content: source })
      })
      const setup = createFlowSession({
        tab: createFlowTab({ path: sourcePath, documentId: 'demo' }),
        resources
      })
      const flow = setup.resources[0]!.resource as FlowResource
      const source = flow.sourceDocuments.value.source!
      const layout = flow.sourceDocuments.value.layout!
      await Promise.all([source.flush(), layout.flush()])
      const persistence: ReturnType<typeof useIdeDocumentPersistence> = useIdeDocumentPersistence({
        writeFile: (_path, operation) => operation(),
        workspace: createTestProjectWorkspace({
          id: 'flow',
          session: { applyChanges: vi.fn(async () => {}) },
          fs: { exists: async () => externalAppeared, createDirectory, readText, writeText }
        }) as never,
        documents: {
          controller: useIdeWorkspace().controller,
          getResource: (path: string) => (path === layoutPath ? layout : source),
          getByPath: () => undefined,
          setSaving: vi.fn(),
          tabs: createSignal([])[0]
        } as never,
        editor: () => null
      })
      const edit =
        '{"version":3,"layouts":{"BP/entities/demo.json":{"cards":{"/events/alert":[12,34]}}}}'
      await layout.commit(edit)

      const external = '{"version":3,"layouts":{"external":{"cards":{}}}}'
      if (externalAppeared) disk.set(layoutPath, external)
      if (externalAppeared) {
        await expect(flow.save()).rejects.toThrow('Could not save')
        expect(createDirectory).not.toHaveBeenCalled()
        expect(disk.get(layoutPath)).toBe(external)
        expect(writeText).not.toHaveBeenCalled()
        expect(layout.dirty.value).toBe(true)
        expect(layout.sourceConflict.value).toBe(true)
      } else {
        await expect(flow.save()).resolves.toBe(true)
        expect(createDirectory).toHaveBeenCalledWith('salp')
        expect(disk.get(layoutPath)).toBe(edit)
        expect(writeText).toHaveBeenCalledWith(layoutPath, edit)
        expect(layout.dirty.value).toBe(false)
        expect(flow.dirty.value).toBe(false)
      }
      resources.clear()
    }
  )
})

describe('save disk verification', () => {
  it.each([
    { error: new Error('I/O failure'), observed: null, allowed: false },
    { error: new DOMException('denied', 'NotAllowedError'), observed: null, allowed: false },
    { error: new DOMException('missing', 'NotFoundError'), observed: 'old', allowed: false },
    { error: new DOMException('missing', 'NotFoundError'), observed: '', allowed: false },
    { error: new DOMException('missing', 'NotFoundError'), observed: null, allowed: true },
    { error: { code: 'not-found' }, observed: null, allowed: true }
  ])(
    'only permits first saves after a confirmed missing file: $allowed / $observed / $error',
    async ({ error, observed, allowed }) => {
      const writeText = vi.fn(async () => {})
      const resource = {
        ...documentProbe({ source: 'new', revision: 1, dirty: true }),
        markClean: vi.fn(),
        observedDisk: () => observed,
        detectDiskConflict: vi.fn(() => false)
      }
      resource.markClean.mockImplementation(() => {
        resource.update({ dirty: false })
      })
      const persistence = useIdeDocumentPersistence({
        writeFile: (_path, operation) => operation(),
        workspace: createTestProjectWorkspace({
          id: 'p',
          session: { applyChanges: vi.fn(async () => {}) },
          fs: {
            readText: vi.fn(async () => {
              throw error
            }),
            writeText
          }
        }) as never,
        documents: {
          controller: useIdeWorkspace().controller,
          getResource: () => resource,
          getByPath: () => ({ id: 'file' }),
          setSaving: vi.fn(),
          tabs: createSignal([])[0]
        } as never,
        editor: () => null
      })
      expect(await persistence.onSave({ path: 'file.json', content: 'new' })).toBe(allowed)
      expect(writeText).toHaveBeenCalledTimes(allowed ? 1 : 0)
    }
  )
})

it('does not start a save write after its preflight read loses the project owner', async () => {
  toastAdd.mockClear()
  const documents = useIdeWorkspace()
  let finishRead!: (source: string) => void
  const readText = vi.fn(
    () =>
      new Promise<string>(resolve => {
        finishRead = resolve
      })
  )
  const writeText = vi.fn(async () => {})
  const project = createTestProjectWorkspace({
    id: 'same',
    session: { applyChanges: vi.fn(async () => {}) },
    fs: { readText, writeText }
  })
  const persistence = useIdeDocumentPersistence({
    writeFile: (_path, operation) => operation(),
    workspace: project as never,
    documents: documents as never,
    editor: () => null
  })
  documents.openInBackground({ path: 'config.json', content: '{}' })
  await documents.getResource('config.json')!.flush()
  const saving = persistence.onSave({ path: 'config.json', content: '{"saved":true}' })
  await vi.waitFor(() => expect(readText).toHaveBeenCalled())
  project.select(() => ({ ...project.currentProject() }))
  finishRead('{}')
  expect(await saving).toBe(false)
  expect(writeText).not.toHaveBeenCalled()
  expect(toastAdd).not.toHaveBeenCalled()
})

it('captures overlay notifications before a pending build mutation and preserves binary sources through a mode reopen', async () => {
  const documents = useIdeWorkspace()
  let finishBuild!: () => void
  const applyChanges = vi.fn(
    () =>
      new Promise<void>(resolve => {
        finishBuild = resolve
      })
  )
  const project = createTestProjectWorkspace({ id: 'same', session: { applyChanges } })
  const originalNotify = vi.fn(async () => {})
  const replacementNotify = vi.fn(async () => {})
  let notify = originalNotify
  const captureFileChangeNotifications = vi.fn(() => notify)
  const persistence = useIdeDocumentPersistence({
    writeFile: (_path, operation) => operation(),
    workspace: project as never,
    documents: documents as never,
    editor: () => null,
    captureFileChangeNotifications
  })
  const pending = persistence.onOverlay({ path: 'BP/a.json', source: '{}', dirty: true })
  await vi.waitFor(() => expect(finishBuild).toBeTypeOf('function'))
  notify = replacementNotify
  finishBuild()
  await pending
  expect(captureFileChangeNotifications).toHaveBeenCalledOnce()
  expect(originalNotify).toHaveBeenCalledExactlyOnceWith('BP/a.json', '{}', { overlay: true })
  expect(replacementNotify).not.toHaveBeenCalled()
  await documents.controller.sources.setDocument('RP/a.png', new Uint8Array([1, 2]), true)
  const before = documents.controller.sources.capture()
  project.select(() => ({
    ...project.currentProject(),
    session: { applyChanges: vi.fn(async () => {}) }
  }))
  expect(documents.controller.sources.capture()).toEqual(before)
})
