import { beforeEach, expect, it, vi } from 'vitest'
import { createProbedServices, documentProbe } from '../../test/documentServices'
import { createTestProjectWorkspace } from '../../test/projectWorkspace'
import {
  createProjectDocumentResource,
  type DocumentResource
} from '~/workbench/resources/editorResources'
import { useIdeWorkspace } from '~/workbench/editor/useIdeWorkspace'

const toastAdd = vi.hoisted(() => vi.fn())
vi.mock('~/composables/useToast', () => ({ useToast: () => ({ add: toastAdd }) }))
beforeEach(() => void toastAdd.mockClear())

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
    const closing = kind === 'all' ? [...tabs, notes] : kind === 'members' ? tabs.slice(0, 2) : tabs
    const project = createTestProjectWorkspace({
      id: 'project',
      session: { applyChanges: vi.fn(async () => {}) }
    })
    const services = createProbedServices({
      workspace: project as never,
      documents: documents as never
    })
    services.closing.request(closing.map(tab => tab.id))
    await vi.waitFor(() => expect(documents.tabs()).toHaveLength(4 - closing.length))
    if (kind === 'members') {
      expect(changed.mock.calls.at(-1)?.[0].tabs.map((tab: { path: string }) => tab.path)).toEqual([
        'c.ts'
      ])
    } else expect(changed).not.toHaveBeenCalled()
    stop()
    await documents.disposeActivation()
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
  const services = createProbedServices({
    workspace: createTestProjectWorkspace({
      id: 'structure-project',
      session: { applyChanges: vi.fn(async () => {}) }
    }) as never,
    documents: {
      controller: useIdeWorkspace().controller,
      tabs: () => tabs,
      getResource: () => resource
    } as never,
    editor: {
      discardTabs: vi.fn(async () => true),
      closeFile
    },
    afterAnswer: async () => {
      persisted = { openTabs: tabs.length, drafts: resource.snapshot().dirty ? 1 : 0 }
      await checkpointGate
    }
  })
  services.closing.request(['structure-tab'])
  await vi.waitFor(() => expect(services.closing.question()).not.toBeNull())
  const discarding = services.closing.answer('discard')
  await vi.waitFor(() => expect(closeFile).toHaveBeenCalledOnce())
  expect(persisted).toEqual({ openTabs: 0, drafts: 0 })
  expect(services.closing.question()).not.toBeNull()
  finishCheckpoint()
  await discarding
  expect(services.closing.question()).toBeNull()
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
    tabs: () => [{ id: 'tab-1', kind: 'file', path: 'BP/example.json' }],
    getResource: vi.fn(() => resource)
  }
  const project = createTestProjectWorkspace({
    id: 'project',
    session,
    fs: {
      readText: vi.fn(async () => '{"canonical":true}')
    }
  })
  const notifyWorkspaceFileChange = vi.fn(async () => undefined)
  const services = createProbedServices({
    workspace: project as never,
    documents: documents as never,
    editor: {
      discardTabs: vi.fn(async () => {
        resource.update({ dirty: false, source: '{"canonical":true}' })
        services.overlays.publish({
          path: 'BP/example.json',
          source: resource.snapshot().source,
          dirty: false
        })
        return true
      }),
      closeFile
    },
    captureFileChangeNotifications: () => notifyWorkspaceFileChange
  })

  services.closing.request(['tab-1'])
  await vi.waitFor(() => expect(services.closing.question()).not.toBeNull())
  await services.closing.answer('discard')

  expect(resource.load).not.toHaveBeenCalled()
  expect(project.projectNow().fs.readText).not.toHaveBeenCalled()
  expect(applyChanges).toHaveBeenCalledWith([{ path: 'BP/example.json', kind: 'upsert' }])
  expect(notifyWorkspaceFileChange).toHaveBeenCalledWith('BP/example.json', '{"canonical":true}', {
    overlay: true
  })
  expect(closeFile).toHaveBeenCalledWith('tab-1')
})

it('keeps a discarded tab open after host restoration fails and retries through its resource', async () => {
  const applyChanges = vi.fn(async () => {})
  const closeFile = vi.fn()
  const readText = vi.fn(async () => '1')
  const services = createProbedServices({
    workspace: createTestProjectWorkspace({
      id: 'project',
      session: { applyChanges },
      fs: { readText }
    }) as never,
    documents: {
      controller: useIdeWorkspace().controller,
      tabs: () => [{ id: 'tab', kind: 'file', path: 'a.json' }],
      getResource: () => resource
    } as never,
    editor: {
      discardTabs: async () => {
        await resource.revert()
        return !resource.dirty.value
      },
      closeFile
    }
  })
  const resource: DocumentResource = createProjectDocumentResource({
    identity: 'a.json',
    path: 'a.json',
    initialSource: '1',
    services: {
      readExternalText: readText,
      publishOverlay: (path, source, dirty) => services.overlays.publish({ path, source, dirty })
    }
  })
  await resource.commit('2')
  applyChanges.mockRejectedValueOnce(new Error('Restoration failed'))
  services.closing.request(['tab'])
  await vi.waitFor(() => expect(services.closing.question()).not.toBeNull())
  await services.closing.answer('discard')
  expect(closeFile).not.toHaveBeenCalled()
  expect(resource.dirty.value).toBe(true)
  expect(services.closing.question()).not.toBeNull()
  await services.closing.answer('discard')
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
    const finishSaveOrDiscard = vi.fn(() => pending)
    const closeFile = vi.fn()
    const project = createTestProjectWorkspace({
      id: 'old',
      session: { applyChanges: vi.fn(async () => {}) }
    })
    const services = createProbedServices({
      workspace: project as never,
      documents: {
        controller: useIdeWorkspace().controller,
        tabs: () => [{ id: 'tab', kind: 'file', path: 'a.json' }],
        getResource: () => documentProbe({ dirty: true })
      } as never,
      editor: { saveTabs: finishSaveOrDiscard, discardTabs: finishSaveOrDiscard, closeFile }
    })
    services.closing.request(['tab'])
    await vi.waitFor(() => expect(services.closing.question()).not.toBeNull())
    const closing = services.closing.answer(operation)
    await vi.waitFor(() => expect(finishSaveOrDiscard).toHaveBeenCalledOnce())
    project.select(() => ({ id: 'next', session: { applyChanges: vi.fn(async () => {}) } }))
    finish(true)
    await closing
    expect(closeFile).not.toHaveBeenCalled()
    expect(services.closing.question()).toBeNull()
    expect(services.closing.question()).toBeNull()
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
    const services = createProbedServices({
      workspace: createTestProjectWorkspace({
        id: 'project',
        session: { applyChanges: vi.fn(async () => {}) }
      }) as never,
      documents: {
        controller: useIdeWorkspace().controller,
        tabs: () => [{ id: 'tab', kind: 'file', path: 'a.json' }],
        getResource: () => resource
      } as never,
      editor: {
        saveTabs: saveTab,
        closeFile
      }
    })
    services.closing.request(['tab'])
    await vi.waitFor(() => expect(services.closing.question()).not.toBeNull())
    resource.update({ dirty })
    await services.closing.answer('save')
    expect(saveTab).toHaveBeenCalledOnce()
    expect(closeFile).toHaveBeenCalledTimes(dirty ? 0 : 1)
    expect(services.closing.question() !== null).toBe(dirty)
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
    tabs: () => [
      { id: 'tab-1', kind: 'file', path: 'BP/shared.json' },
      { id: 'tab-2', kind: 'file', path: 'BP/shared.json' }
    ],
    getResource: vi.fn(() => resource),
    // The other tab keeps the edits.
    tabHost: { dirtyCloseFiles: () => [] }
  }
  const services = createProbedServices({
    workspace: createTestProjectWorkspace({
      id: 'project',
      session: { applyChanges: vi.fn(async (changes: unknown[]) => changes) },
      fs: { readText: vi.fn(async () => '{"canonical":true}') }
    }) as never,
    documents: documents as never,
    editor: {
      discardTabs: discardTab,
      closeFile
    }
  })

  services.closing.request(['tab-1'])
  await vi.waitFor(() => expect(closeFile).toHaveBeenCalledWith('tab-1'))

  expect(services.closing.question()).toBeNull()
  expect(discardTab).not.toHaveBeenCalled()
  expect(resource.load).not.toHaveBeenCalled()
  expect(resource.snapshot().dirty).toBe(true)
})

it('keeps an overlay-only document open when its external file is missing', async () => {
  const closeFile = vi.fn()
  const documents = {
    controller: useIdeWorkspace().controller,
    tabs: () => [{ id: 'tab-1', kind: 'file', path: 'BP/new.json' }],
    getResource: vi.fn(() => documentProbe({ dirty: true }))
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
  const services = createProbedServices({
    workspace: project as never,
    documents: documents as never,
    editor: {
      discardTabs: vi.fn(async () => false),
      closeFile
    }
  })

  services.closing.request(['tab-1'])
  await vi.waitFor(() => expect(services.closing.question()).not.toBeNull())
  await services.closing.answer('discard')

  expect(closeFile).not.toHaveBeenCalled()
  expect(services.closing.question()).toMatchObject({ batch: ['tab-1'], files: ['BP/new.json'] })
})

it('flushes debounced visual edits before deciding a tab is clean', async () => {
  const resource = documentProbe()
  const closeFile = vi.fn()
  const flushTab = vi.fn(async () => {
    resource.update({ dirty: true })
  })
  const documents = {
    controller: useIdeWorkspace().controller,
    tabs: () => [{ id: 'tab-1', kind: 'structure', path: 'BP/structures/house.mcstructure' }],
    getResource: vi.fn(() => resource)
  }
  const services = createProbedServices({
    workspace: createTestProjectWorkspace(null) as never,
    documents: documents as never,
    editor: { flushTab, closeFile }
  })

  services.closing.request(['tab-1'])
  await vi.waitFor(() =>
    expect(services.closing.question()).toMatchObject({
      batch: ['tab-1'],
      files: ['BP/structures/house.mcstructure']
    })
  )

  expect(flushTab).toHaveBeenCalledWith('tab-1')
  expect(closeFile).not.toHaveBeenCalled()
})

it('keeps a Flow tab dirty when only its layout sidecar changed', async () => {
  const closeFile = vi.fn()
  const documents = {
    controller: useIdeWorkspace().controller,
    tabs: () => [{ id: 'flow-tab', kind: 'flow', path: 'BP/entities/demo.json' }],
    tabHost: { dirtyCloseFiles: () => ['salp/flow-layouts.json'] }
  }
  const services = createProbedServices({
    workspace: createTestProjectWorkspace(null) as never,
    documents: documents as never,
    editor: { closeFile }
  })

  services.closing.request(['flow-tab'])
  await vi.waitFor(() =>
    expect(services.closing.question()).toMatchObject({
      batch: ['flow-tab'],
      files: ['salp/flow-layouts.json']
    })
  )

  expect(closeFile).not.toHaveBeenCalled()
})

it('checks the editor tab after flushing secondary resources', async () => {
  const closeFile = vi.fn()
  const unsaved: string[] = []
  const flushTab = vi.fn(async () => void unsaved.push('salp/flow-layouts.json'))
  const documents = {
    controller: useIdeWorkspace().controller,
    tabs: () => [{ id: 'flow-tab', kind: 'flow', path: 'BP/entities/demo.json' }],
    tabHost: { dirtyCloseFiles: () => unsaved }
  }
  const services = createProbedServices({
    workspace: createTestProjectWorkspace(null) as never,
    documents: documents as never,
    editor: { flushTab, closeFile }
  })

  services.closing.request(['flow-tab'])
  await vi.waitFor(() =>
    expect(services.closing.question()).toMatchObject({
      batch: ['flow-tab'],
      files: ['salp/flow-layouts.json']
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
    tabs: () => [
      {
        id: 'tab-1',
        kind: 'structure',
        path: 'BP/structures/house.mcstructure'
      }
    ],
    getResource: vi.fn(() => documentProbe({ dirty: true }))
  }
  const project = createTestProjectWorkspace({
    id: 'project',
    session: { applyChanges: vi.fn() },
    fs: { readText }
  })
  const services = createProbedServices({
    workspace: project as never,
    documents: documents as never,
    editor: {
      discardTabs: vi.fn(async () => true),
      closeFile
    }
  })

  services.closing.request(['tab-1'])
  await vi.waitFor(() => expect(services.closing.question()).not.toBeNull())
  await services.closing.answer('discard')

  expect(readText).not.toHaveBeenCalled()
  expect(closeFile).toHaveBeenCalledWith('tab-1')
})
