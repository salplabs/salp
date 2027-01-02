import { projectChanges } from './projectChanges'
import { editorServices } from '../../test/editorServices'
import { beforeEach, expect, it, vi } from 'vitest'
import { createProbedServices, documentProbe } from '../../test/documentServices'
import { createTestProjectWorkspace } from '../../test/projectWorkspace'
import { HostFailure } from '@salplabs/ide-runtime/protocol'
import type { DraftSource } from '@salplabs/ide-runtime/protocol'
import { useWorkspace } from '../../test/workspace'
import { acquireLinkedFiles } from '~/workbench/editor/linkedFiles'

const toastAdd = vi.hoisted(() => vi.fn())
vi.mock('~/shell/notifications/useToast', () => ({ useToast: () => ({ add: toastAdd }) }))
beforeEach(() => void toastAdd.mockClear())

it.each([false, true])(
  'keeps studio edits of an open file unsaved until Save (initially dirty: %s)',
  async initiallyDirty => {
    const path = 'BP/worldgen/template_pools/halls.json'
    const original = '{"weight":1}'
    const next = '{"weight":3}'
    let disk = original
    const documents = useWorkspace()
    const writeText = vi.fn(async (_path: string, source: string) => {
      disk = source
    })
    const notifyWorkspaceFileChange = vi.fn(
      async (_path: string, _source: DraftSource | null) => {}
    )
    const services = createProbedServices({
      workspace: createTestProjectWorkspace({
        id: 'jigsaw',
        session: { applyChanges: vi.fn(async () => ({ revision: 42 })) },
        fs: { exists: async () => true, readText: async () => disk, writeText }
      }) as never,
      documents: documents as never,
      captureFileChangeNotifications: () => notifyWorkspaceFileChange
    })
    documents.resources.bindServices(
      editorServices({
        readText: async () => disk,
        saveText: services.saves.saveText,
        publishOverlay: (path, source, dirty) => services.overlays.publish({ path, source, dirty })
      })
    )
    documents.openInBackground({ path, content: original })
    const document = documents.getResource(path)!
    if (initiallyDirty) await document.commit('{"weight":2}')
    const handle = acquireLinkedFiles({
      tab: { id: 'studio' } as never,
      resources: documents.resources
    })
    try {
      expect(await handle.resource.edit([{ path, update: () => next }])).not.toBeNull()
      await services.overlays.flush()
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
    const services = createProbedServices({
      workspace: createTestProjectWorkspace({
        id: 'project',
        session: { applyChanges }
      }) as never,
      documents: { controller: useWorkspace().controller, tabs: () => [] } as never,
      captureFileChangeNotifications: () => notifyWorkspaceFileChange
    })
    services.overlays.publish({ path: 'BP/example.json', source: 'first', dirty: true })
    await expect(services.overlays.flush()).rejects.toBe(error)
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
    services.overlays.publish({ path: 'BP/example.json', source: 'retry', dirty: true })
    await services.overlays.flush()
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
  const notifyWorkspaceFileChange = vi.fn(async () => undefined)
  const services = createProbedServices({
    workspace: project as never,
    documents: { controller: useWorkspace().controller, tabs: () => [] } as never,
    captureFileChangeNotifications: () => notifyWorkspaceFileChange
  })

  services.overlays.publish({ path: 'BP/example.json', source: 'old-1', dirty: true })
  await oldOverlayStarted
  services.overlays.publish({ path: 'BP/example.json', source: 'old-2', dirty: true })

  project.select(() => ({ id: 'next-project', session: nextSession }))
  services.overlays.publish({ path: 'BP/example.json', source: 'next-1', dirty: true })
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

it('publishes a clean overlay as an upsert instead of retaining a stale overlay', async () => {
  const applyChanges = vi.fn(async (changes: unknown[]) => changes)
  const services = createProbedServices({
    workspace: createTestProjectWorkspace({ id: 'project', session: { applyChanges } }) as never,
    documents: { controller: useWorkspace().controller, tabs: () => [] } as never
  })

  services.overlays.publish({ path: 'BP/example.json', source: '{"clean":true}', dirty: false })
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
  const services = createProbedServices({
    workspace: createTestProjectWorkspace({
      id: 'project',
      session: { applyChanges },
      fs: {
        exists: async () => true,
        readText: async () => '{}',
        writeText: vi.fn(async () => undefined)
      }
    }) as never,
    documents: {
      controller: useWorkspace().controller,
      tabs: () => [],
      getResource: () => documentProbe()
    } as never
  })

  services.overlays.publish({ path: 'BP/example.json', source: '{"edited":true}', dirty: true })
  await overlayStarted

  const document = {
    path: 'BP/example.json',
    authorizeWrite: (disk: string | null) => disk === '{}',
    snapshot: () => ({ source: '{"edited":true}' })
  }
  const saved = services.saves.saveText(document, '{"edited":true}')
  if ((await saved.onDisk).kind === 'conflict') throw new Error('Unexpected conflict')
  expect(applyChanges).toHaveBeenCalledTimes(1)

  releaseOverlay?.()
  await saved.published
  expect(applyChanges.mock.calls.map(([changes]) => changes[0]?.kind)).toEqual([
    'overlay',
    'upsert'
  ])
  expect(toastAdd).not.toHaveBeenCalled()
})

it('publishes copied binary overlays to the build session and clears them on discard', async () => {
  const applyChanges = vi.fn(async () => {})
  const emitAssetChange = vi.fn()
  const services = createProbedServices({
    workspace: createTestProjectWorkspace({ id: 'binary', session: { applyChanges } }) as never,
    documents: useWorkspace() as never,
    emitAssetChange
  })
  const bytes = new Uint8Array([255, 1])
  services.overlays.publish({ path: 'RP/a.png', bytes, dirty: true })
  bytes[0] = 0
  await vi.waitFor(() =>
    expect(applyChanges).toHaveBeenCalledWith([
      { path: 'RP/a.png', kind: 'binary-overlay', bytes: new Uint8Array([255, 1]) }
    ])
  )
  services.overlays.publish({ path: 'RP/a.png', bytes, dirty: false })
  await vi.waitFor(() =>
    expect(applyChanges).toHaveBeenLastCalledWith([{ path: 'RP/a.png', kind: 'upsert' }])
  )
  await services.overlays.flush()
  // The editor of the file must not take them for a change on disk.
  expect(emitAssetChange.mock.calls.map(([change]) => change.isOverlay)).toEqual([true, true])
})

it('captures overlay notifications before a pending build mutation and preserves binary sources through a mode reopen', async () => {
  const documents = useWorkspace()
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
  const services = createProbedServices({
    workspace: project as never,
    documents: documents as never,
    captureFileChangeNotifications
  })
  const pending = services.overlays.publish({ path: 'BP/a.json', source: '{}', dirty: true })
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
    ...project.projectNow(),
    session: { applyChanges: vi.fn(async () => {}) }
  }))
  expect(documents.controller.sources.capture()).toEqual(before)
})

it.each(['text', 'bytes'] as const)(
  'reports a failed overlay of several edits once: %s',
  async kind => {
    const change = Promise.withResolvers<void>()
    const applyChanges = vi.fn(() => change.promise)
    const services = createProbedServices({
      workspace: createTestProjectWorkspace({ id: 'p', session: { applyChanges } }) as never,
      documents: useWorkspace() as never
    })
    const edit = (text: string) =>
      kind === 'text'
        ? services.overlays.publish({ path: 'a.json', source: text, dirty: true })
        : services.overlays.publish({ path: 'a.png', bytes: new Uint8Array(3), dirty: true })
    const edits = [edit('1'), edit('2')]
    await vi.waitFor(() => expect(applyChanges).toHaveBeenCalledOnce())
    edits.push(edit('3'))
    change.reject(new Error('The session is broken'))
    await Promise.allSettled(edits)
    await Promise.resolve()
    expect(toastAdd).toHaveBeenCalledOnce()
  }
)

it('reports a failed edit during flush even when another file succeeds', async () => {
  const failure = new Error('First edit failed')
  const applyChanges = vi.fn().mockRejectedValueOnce(failure).mockResolvedValue({})
  const services = createProbedServices({
    workspace: createTestProjectWorkspace({ id: 'files', session: { applyChanges } }) as never,
    documents: useWorkspace() as never
  })
  services.overlays.publish({ path: 'first.json', source: '1', dirty: true })
  services.overlays.publish({ path: 'second.json', source: '2', dirty: true })
  await expect(services.overlays.flush()).rejects.toBe(failure)
})

it('does not send an older queued draft to the index after a save', async () => {
  const path = 'pending.json'
  const first = Promise.withResolvers<void>()
  const sent: string[] = []
  const services = createProbedServices({
    workspace: createTestProjectWorkspace({
      id: 'files',
      session: { applyChanges: async () => ({ revision: 2 }) },
      fs: { readText: async () => '', writeText: async () => {} }
    }) as never,
    documents: useWorkspace() as never,
    captureFileChangeNotifications: () => async (_path, source) => {
      sent.push(String(source))
      if (source === 'first') await first.promise
    }
  })
  await services.overlays.publish({ path, source: 'first', dirty: true })
  await services.overlays.publish({ path, source: 'second', dirty: true })
  const save = services.saves.saveText(
    { path, authorizeWrite: () => true, snapshot: () => ({ source: 'saved' }) },
    'saved'
  )
  await save.onDisk
  await new Promise(resolve => setTimeout(resolve))
  first.resolve()
  await save.published
  await services.overlays.flush()
  expect(sent.at(-1)).toBe('saved')
})

it('reports a language failure during flush while a later session update is busy', async () => {
  const language = Promise.withResolvers<void>()
  const session = Promise.withResolvers<void>()
  const applyChanges = vi
    .fn(async () => {})
    .mockResolvedValueOnce(undefined)
    .mockReturnValueOnce(session.promise)
  const services = createProbedServices({
    workspace: createTestProjectWorkspace({ id: 'files', session: { applyChanges } }) as never,
    documents: useWorkspace() as never,
    captureFileChangeNotifications: () => path =>
      path === 'a' ? language.promise : Promise.resolve()
  })
  await services.overlays.publish({ path: 'a', source: 'one', dirty: true })
  const later = services.overlays.publish({ path: 'b', source: 'two', dirty: true })
  const flushed = expect(services.overlays.flush()).rejects.toThrow('offline')
  language.reject(new Error('offline'))
  await new Promise(resolve => setTimeout(resolve))
  session.resolve()
  await later
  await flushed
})

it('drains queued child drafts before removing their folder from the index', async () => {
  const first = Promise.withResolvers<void>()
  const sent: string[] = []
  const workspace = createTestProjectWorkspace({
    id: 'files',
    session: { applyChanges: async () => ({ revision: 1 }) }
  })
  const services = createProbedServices({
    workspace: workspace as never,
    documents: useWorkspace() as never,
    captureFileChangeNotifications: () => async (_path, source) => {
      sent.push(String(source))
      if (source === 'first') await first.promise
    }
  })
  const path = 'folder/child.json'
  await services.overlays.publish({ path, source: 'first', dirty: true })
  await services.overlays.publish({ path, source: 'second', dirty: true })
  const deletion = projectChanges(workspace.projectNow().session as never).publish(
    {
      fs: {} as never,
      notifyLsp: async () => {
        sent.push('removed')
      }
    },
    [{ kind: 'unlink', path: './folder' }]
  )
  await new Promise(resolve => setTimeout(resolve))
  first.resolve()
  await deletion
  await services.overlays.flush()
  expect(sent).toEqual(['first', 'second', 'removed'])
})

it.each(['text', 'bytes'])(
  'delivers an accepted %s draft even when an older move cannot be indexed',
  async kind => {
    const applyChanges = vi
      .fn(async () => ({ revision: 22 }))
      .mockRejectedValueOnce(new Error('busy'))
    const session = { applyChanges }
    const owner = projectChanges(session as never)
    const notify = vi.fn(async () => {})
    const emitAssetChange = vi.fn()
    const services = createProbedServices({
      workspace: createTestProjectWorkspace({ id: 'p', session }) as never,
      documents: useWorkspace() as never,
      captureFileChangeNotifications: () => notify,
      emitAssetChange
    })
    await expect(
      owner.publish(
        { fs: {} as never, notifyLsp: vi.fn().mockRejectedValue(new Error('index unavailable')) },
        [{ kind: 'rename', path: 'old.json', to: 'new.json', content: '{}' }]
      )
    ).rejects.toThrow('busy')
    const pending = services.overlays.publish(
      kind === 'text'
        ? { path: 'current.json', source: 'hello', dirty: true }
        : { path: 'current.png', bytes: new Uint8Array([1]), dirty: true }
    )
    await expect(pending).rejects.toThrow('index unavailable')
    if (kind === 'text')
      expect(notify).toHaveBeenCalledWith('current.json', 'hello', { overlay: true })
    else
      expect(emitAssetChange).toHaveBeenCalledWith(
        expect.objectContaining({ path: 'current.png', isOverlay: true })
      )
  }
)
