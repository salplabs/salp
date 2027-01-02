import { editorServices } from '../../test/editorServices'
import { beforeEach, expect, it, vi } from 'vitest'
import { createProbedServices } from '../../test/documentServices'
import { isNotFound } from './notFound'
import { createTestProjectWorkspace } from '../../test/projectWorkspace'
import { createBinaryResource } from '~/workbench/resources/binaryResource'
import { createWorkspaceDocuments, useWorkspace } from '../../test/workspace'
import { createFlowSession } from '~/features/flow/ui/parts'
import { createFlowTab } from '~/features/flow/flowContracts'
import { EditorResourceRegistry } from '~/workbench/resources/editorResourceStore'
import type { FlowResource } from '~/features/flow/flowEditorResource'
import { createResourceCollection } from '~/workbench/resources/resourceCollection'

const toastAdd = vi.hoisted(() => vi.fn())
vi.mock('~/shell/notifications/useToast', () => ({ useToast: () => ({ add: toastAdd }) }))
beforeEach(() => void toastAdd.mockClear())

it.each([false, true])(
  'stops resource Save All after a project changes during persistence (reject: %s)',
  async reject => {
    const documents = useWorkspace()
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
    const services = createProbedServices({
      workspace: project as never,
      documents: documents as never,
      scheduleWatchBuild
    })
    // Open first, then bind persistence, as the application does.
    // Exceed SAVE_ALL_CONCURRENCY (8) so file-8.json stays queued behind the active batch.
    for (let index = 0; index < 9; index++) {
      const path = `file-${index}.json`
      documents.openInBackground({ path, content: '{}' })
      await documents.getResource(path)!.commit('{"edited":true}')
    }
    documents.resources.bindServices(
      editorServices({
        saveText: services.saves.saveText
      })
    )
    const saving = documents.saveAll()
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledTimes(8))
    project.select(() => ({
      ...project.projectNow(),
      id: 'new',
      session: { applyChanges: vi.fn(async () => {}) }
    }))
    documents.startProject(null)
    releases.splice(0).forEach(release => release())
    await expect(saving).rejects.toThrow('Workspace operation is stale')
    expect(writeText).toHaveBeenCalledTimes(8)
    expect(writeText).not.toHaveBeenCalledWith('file-8.json', expect.anything())
    expect(applyChanges).not.toHaveBeenCalled()
    expect(scheduleWatchBuild).not.toHaveBeenCalled()
    expect(toastAdd).not.toHaveBeenCalled()
    if (reject)
      expect(report).toHaveBeenCalledExactlyOnceWith('[salp] Retired project save failed', failure)
    else expect(report).not.toHaveBeenCalled()
    report.mockRestore()
  }
)

it.each([false, true])(
  'drains accepted image storage and preserves failure diagnostics without marking the next source clean (failure: %s)',
  async fails => {
    const documents = useWorkspace()
    const report = vi.spyOn(console, 'error').mockImplementation(() => {})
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
    const services = createProbedServices({
      workspace: createTestProjectWorkspace({
        id: 'old',
        session: { applyChanges },
        fs: { exists: async () => true, writeBytes }
      }) as never,
      documents: documents as never,
      emitAssetChange
    })
    try {
      const failure = new Error('Image storage disconnected')
      let settled = false
      const saving = services.saves.saveBytes({ path: 'a.png' }, new Uint8Array([1]))
      void saving.catch(() => {
        settled = true
      })
      await vi.waitFor(() => expect(writeBytes).toHaveBeenCalledOnce())
      documents.startProject(null)
      documents.controller.sources.set('a.png', new Uint8Array([2]))
      await Promise.resolve()
      expect(settled).toBe(false)
      if (fails) reject(failure)
      else resolve()
      await expect(saving).rejects.toThrow('stale')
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
      await documents.disposeActivation()
    }
  }
)

it('keeps the binary overlay when Undo returns to the old disk contents during a save', async () => {
  const path = 'a.png'
  const original = new Uint8Array([1])
  const edited = new Uint8Array([2])
  const started = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const applyChanges = vi.fn(async () => {})
  const emitAssetChange = vi.fn()
  const documents = createWorkspaceDocuments()
  let disk: Uint8Array = original
  const { saves, overlays } = createProbedServices({
    workspace: createTestProjectWorkspace({
      id: 'editor',
      session: { applyChanges },
      fs: {
        exists: async () => true,
        writeBytes: async (_path: string, bytes: Uint8Array) => {
          started.resolve()
          await finish.promise
          disk = bytes
        }
      }
    }) as never,
    documents,
    emitAssetChange
  })
  const file = createBinaryResource<Uint8Array>({
    identity: path,
    sourcePaths: [path],
    decode: bytes => bytes,
    encode: bytes => bytes,
    clone: bytes => bytes.slice(),
    readExternal: async () => disk,
    save: (bytes, check) => saves.saveBytes({ path, ...check }, bytes),
    onOverlay: overlay => overlays.publish({ path, ...overlay })
  })
  try {
    await file.load(original)
    await file.commit(edited)
    const saving = file.save()
    await started.promise
    await file.undo()
    const changes = [{ path, kind: 'binary-overlay', bytes: original }]
    expect(applyChanges).toHaveBeenLastCalledWith(changes)
    expect(documents.controller.sources.capture()).toEqual(changes)
    finish.resolve()
    expect(await saving).toBe(false)
    expect(disk).toEqual(edited)
    expect(file.snapshot()).toMatchObject({ dirty: true, bytes: original })
    expect(applyChanges).toHaveBeenLastCalledWith(changes)
    expect(documents.controller.sources.capture()).toEqual(changes)
    expect(emitAssetChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ path, content: original, isOverlay: true })
    )
  } finally {
    finish.resolve()
    file.dispose()
    await documents.dispose()
  }
})

it('checks for external changes after checking whether the asset exists', async () => {
  const path = 'textures/a.png'
  let changed = false
  const documents = createWorkspaceDocuments()
  const writeBytes = vi.fn()
  const { saves } = createProbedServices({
    workspace: createTestProjectWorkspace({
      id: 'editor',
      session: { applyChanges: vi.fn() },
      fs: {
        exists: async (name: string) => {
          if (name === path) changed = true
          return true
        },
        writeBytes
      }
    }) as never,
    documents
  })
  async function checkDisk() {
    if (changed) throw new Error('External change')
  }
  await expect(saves.saveBytes({ path, checkDisk }, new Uint8Array([2]))).rejects.toThrow(
    'External change'
  )
  expect(writeBytes).not.toHaveBeenCalled()
  await documents.dispose()
})

it('protects Undo after a physical write overtaken by an edit', async () => {
  const path = 'example.txt'
  let disk = 'initial'
  const documents = useWorkspace()
  const started = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const services = createProbedServices({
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
    documents: documents as never
  })
  documents.resources.bindServices(
    editorServices({
      saveText: services.saves.saveText
    })
  )
  documents.openInBackground({ path, content: disk })
  const document = documents.getResource(path)!
  await document.commit('written', { allowInvalid: true })
  const save = document.save()
  await started.promise
  await document.commit('edited', { allowInvalid: true })
  finish.resolve()
  await expect(save).resolves.toBe(false)
  expect(disk).toBe('written')
  expect(await document.undo()).toBe(true)
  expect(await document.undo()).toBe(true)
  expect(document.source.value).toBe('initial')
  expect(document.dirty.value).toBe(true)
  expect(await document.applyExternal('later')).toBe('conflict')
  await documents.disposeActivation()
})

it.each(['project', 'project closed', 'closed', 'revision', 'conflict'] as const)(
  'does not mark a document as saved after this changed during the write: %s',
  async change => {
    const finish = Promise.withResolvers<void>()
    const writeText = vi.fn(() => finish.promise)
    const applyChanges = vi.fn(async () => {})
    const project = createTestProjectWorkspace<object | null>({
      id: 'old',
      session: { applyChanges },
      fs: { exists: async () => true, readText: async () => 'disk', writeText }
    })
    const documents = useWorkspace()
    const notifyWorkspaceFileChange = vi.fn(async () => {})
    const services = createProbedServices({
      workspace: project as never,
      documents: documents as never,
      captureFileChangeNotifications: () => notifyWorkspaceFileChange
    })
    documents.resources.bindServices(editorServices({ saveText: services.saves.saveText }))
    documents.openInBackground({ path: 'file.txt', content: 'disk' })
    const document = documents.getResource('file.txt')!
    await document.commit('saved')
    const save = document.save()
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledOnce())
    if (change === 'project') project.select(() => ({ ...project.projectNow(), id: 'next' }))
    if (change === 'project closed') project.select(null)
    if (change === 'closed') document.dispose()
    if (change === 'conflict') await document.applyExternal('outside')
    if (change === 'revision') {
      // Undoing an edit restores the text, but not the position in the history.
      await document.commit('edited')
      await document.undo()
    }
    finish.resolve()
    const isRetired = change.startsWith('project')
    if (isRetired) await expect(save).rejects.toThrow('stale')
    else await expect(save).resolves.toBe(false)
    if (change === 'conflict') expect(document.snapshot().externalSourceText).toBe('outside')
    if (isRetired || change === 'conflict') expect(document.snapshot().dirty).toBe(true)
    if (isRetired) {
      expect(applyChanges).not.toHaveBeenCalled()
      expect(notifyWorkspaceFileChange).not.toHaveBeenCalled()
    }
    await documents.disposeActivation()
  }
)

it('saves a binary transaction admitted before its native publication settles', async () => {
  const documents = useWorkspace()
  const path = 'RP/textures/transaction.png'
  const handle = documents.resources.acquire('binary:transaction', () =>
    createBinaryResource({
      identity: 'binary:transaction',
      sourcePaths: [path],
      decode: bytes => bytes.slice(),
      encode: value => value.slice(),
      clone: value => value.slice(),
      save: (bytes, check) => services.saves.saveBytes({ path, ...check }, bytes)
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
  const services = createProbedServices({
    workspace: createTestProjectWorkspace({
      id: 'binary',
      session: { applyChanges },
      fs: {
        exists: async () => true,
        writeBytes
      }
    }) as never,
    documents: documents as never
  })
  const bytes = new Uint8Array([2])
  const previousRevision = resource.snapshot().revision
  expect(resource.stageValue(bytes, previousRevision, resource.createTransaction())).toBe(true)
  // Transaction staging is an immediate command; native consumers settle afterward.
  expect(resource.snapshot().revision).toBe(previousRevision + 1)
  expect(await resource.save()).toBe(true)
  expect(writeBytes).toHaveBeenCalledWith(path, bytes)
  expect(resource.snapshot().dirty).toBe(false)
  expect(markClean).not.toHaveBeenCalled()
  expect(applyChanges).toHaveBeenCalledWith([{ path, kind: 'upsert' }])
  studio.release()
  handle.release()
  await documents.disposeActivation()
})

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
    const resources = new EditorResourceRegistry(
      editorServices({
        parseJsonc: source => JSON.parse(source),
        readExternalText: readText,
        saveText: (document, text) => services.saves.saveText(document, text)
      })
    )
    const setup = createFlowSession({
      tab: createFlowTab({ path: sourcePath }),
      resources
    })
    const flow = setup.resources[0]!.resource as FlowResource
    const source = flow.sourceDocuments.value.source!
    const layout = flow.sourceDocuments.value.layout!
    await Promise.all([source.flush(), layout.flush()])
    const services: ReturnType<typeof createProbedServices> = createProbedServices({
      workspace: createTestProjectWorkspace({
        id: 'flow',
        session: { applyChanges: vi.fn(async () => {}) },
        fs: { exists: async () => externalAppeared, createDirectory, readText, writeText }
      }) as never,
      documents: {
        controller: useWorkspace().controller,
        getResource: (path: string) => (path === layoutPath ? layout : source),
        tabs: () => []
      } as never
    })
    const edit =
      '{"version":3,"layouts":{"BP/entities/demo.json":{"cards":{"/events/alert":[12,34]}}}}'
    await layout.commit(edit)

    const external = '{"version":3,"layouts":{"external":{"cards":{}}}}'
    if (externalAppeared) disk.set(layoutPath, external)
    if (externalAppeared) {
      await expect(flow.save()).resolves.toBe(false)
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
    const services = createProbedServices({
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
      documents: useWorkspace() as never
    })
    const document = {
      path: 'file.json',
      authorizeWrite: (disk: string | null) => disk === (observed ?? null),
      snapshot: () => ({ source: 'new' })
    }
    const saved = await services.saves
      .saveText(document, 'new')
      .published.catch((cause: unknown) => cause)
    if (allowed) expect(saved).toMatchObject({ kind: 'written' })
    else if (isNotFound(error)) expect(saved).toEqual({ kind: 'conflict', disk: null })
    else expect(saved).toBe(error)
    expect(writeText).toHaveBeenCalledTimes(allowed ? 1 : 0)
  }
)

it('does not start a save write after its preflight read loses the project owner', async () => {
  const documents = useWorkspace()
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
  const services = createProbedServices({
    workspace: project as never,
    documents: documents as never
  })
  documents.openInBackground({ path: 'config.json', content: '{}' })
  documents.resources.bindServices(editorServices({ saveText: services.saves.saveText }))
  const document = documents.getResource('config.json')!
  await document.commit('{"saved":true}')
  const saving = document.save()
  await vi.waitFor(() => expect(readText).toHaveBeenCalled())
  project.select(() => ({ ...project.projectNow() }))
  finishRead('{}')
  await expect(saving).rejects.toThrow('stale')
  expect(writeText).not.toHaveBeenCalled()
  expect(toastAdd).not.toHaveBeenCalled()
})

it.each([
  ['BP/structures/house.mcstructure', 'unknown'],
  ['RP/textures/house.png', 'texture']
])('announces saved bytes of %s as %s', async (path, kind) => {
  const emitAssetChange = vi.fn()
  const services = createProbedServices({
    workspace: createTestProjectWorkspace({
      id: 'p',
      session: { applyChanges: vi.fn(async () => {}) },
      fs: { exists: async () => true, writeBytes: async () => {} }
    }) as never,
    documents: useWorkspace() as never,
    emitAssetChange
  })
  await services.saves.saveBytes({ path }, new Uint8Array([1]))
  expect(emitAssetChange).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ path, kind }))
})

it.each([
  ['a.txt', 'old', 0],
  ['.gitignore', 'old', 1],
  ['new.txt', null, 1]
] as const)('updates the file list when needed for %s', async (path, disk, expected) => {
  const documents = useWorkspace()
  const fileListChanged = vi.fn()
  const services = createProbedServices({
    workspace: createTestProjectWorkspace({
      id: 'files',
      session: { applyChanges: async () => ({ revision: 1 }) },
      fs: {
        readText: async () => {
          if (disk === null) throw Object.assign(new Error('missing'), { code: 'not-found' })
          return disk
        },
        writeText: async () => {}
      }
    }) as never,
    documents: documents as never,
    fileListChanged
  })
  await services.saves.saveText(
    { path, authorizeWrite: () => true, snapshot: () => ({ source: 'new' }) },
    'new'
  ).published
  expect(fileListChanged).toHaveBeenCalledTimes(expected)
})

it('keeps the disk result when indexing fails and publishes a later save', async () => {
  const path = 'file.txt'
  const writeText = vi.fn(async () => {})
  const applyChanges = vi.fn(async () => ({ revision: 1 }))
  const notify = vi.fn(async () => {}).mockRejectedValueOnce(new Error('offline'))
  const services = createProbedServices({
    workspace: createTestProjectWorkspace({
      id: 'files',
      session: { applyChanges },
      fs: { readText: async () => '', writeText }
    }) as never,
    documents: useWorkspace() as never,
    captureFileChangeNotifications: () => notify
  })
  const save = (source: string) =>
    services.saves.saveText(
      {
        path,
        authorizeWrite: () => true,
        snapshot: () => ({ source })
      },
      source
    )
  const first = save('one')
  await expect(first.onDisk).resolves.toEqual({ kind: 'written' })
  await expect(first.published).rejects.toThrow('offline')
  await expect(save('two').published).resolves.toEqual({ kind: 'written' })
  expect(writeText.mock.calls).toEqual([
    [path, 'one'],
    [path, 'two']
  ])
  expect(applyChanges).toHaveBeenCalledTimes(2)
  expect(notify).toHaveBeenLastCalledWith(path, 'two', { revision: 1 })
})

it('clears the saved binary overlay even when indexing its structure fails', async () => {
  const path = 'house.mcstructure'
  const applyChanges = vi.fn(async () => ({ revision: 1 }))
  const services = createProbedServices({
    workspace: createTestProjectWorkspace({
      id: 'files',
      session: { applyChanges },
      fs: { exists: async () => true, writeBytes: async () => {} }
    }) as never,
    documents: useWorkspace() as never,
    captureFileChangeNotifications: () => async () => {
      throw new Error('offline')
    }
  })
  await expect(services.saves.saveBytes({ path }, new Uint8Array([1]))).rejects.toThrow('offline')
  expect(applyChanges).toHaveBeenCalledExactlyOnceWith([{ path, kind: 'upsert' }])
})
