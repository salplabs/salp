import { projectChanges } from './projectChanges'
import { createProjectLifetime } from '~/project/projectOperation'
import { listFiles } from '../../test/listFiles'
import { createTestProjectWorkspace } from '../../test/projectWorkspace'

import { describe, expect, it, vi } from 'vite-plus/test'
import { configuredWorldDirectories } from '@salplabs/ide-runtime/browser/shell'
import { trashProjectPath } from '@salplabs/ide-runtime/browser/trash'
import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import { WorkspaceController, WorkspaceMove } from '@salplabs/ide-core/workspace'
import { documentPathSuffix } from '~/workbench/editor/documentIdentity'
import { useFileMutations } from './useFileMutations'
import { DiscardedEdits } from '~/workbench/resources/discardedEdits'
import type { WorkspaceDocuments } from './useWorkspaceDocuments'

vi.mock('@salplabs/ide-runtime/browser/shell', async original => ({
  ...(await original<typeof import('@salplabs/ide-runtime/browser/shell')>()),
  configuredWorldDirectories: vi.fn(async () => ['worlds'])
}))
vi.mock('@salplabs/ide-runtime/browser/trash', () => ({
  trashProjectPath: vi.fn(async (fs: { remove(path: string): Promise<void> }, path: string) =>
    fs.remove(path)
  )
}))

function fixture() {
  const rename = vi.fn(async () => {})
  const remove = vi.fn(async () => {})
  const readText = vi.fn(async () => 'saved source')
  const applyChanges = vi.fn(async () => ({ revision: 7 }))
  const project = createTestProjectWorkspace({
    fs: {
      rename,
      remove,
      readText,
      list: async (folder: string) =>
        listFiles(
          [
            'BP/folder/live.json',
            'BP/old.json',
            'RP/old.png',
            'old.ts',
            'a',
            'restored.json',
            'BP/copy.json',
            'BP/moved/'
          ],
          folder
        ),
      exists: async () => false,
      copy: vi.fn(),
      createDirectory: vi.fn(),
      createFile: vi.fn()
    },
    session: { applyChanges }
  } as unknown as OpenedProject)
  const remapPath = vi.fn((from: string, to: string, _moves: unknown) => {
    const suffix = documentPathSuffix(live.path, from)
    if (suffix !== null) live.path = `${to}${suffix}`
    return {
      drafts: controller.sources.remap(new WorkspaceMove(from, to)),
      errors: [] as unknown[]
    }
  })
  const close = vi.fn()
  const controller = new WorkspaceController({
    resources: () => [],
    getDocument: () => undefined,
    retainDocument: () => {
      throw new Error('Unexpected retain')
    },
    readText
  })
  const live = {
    path: 'BP/folder/live.json',
    sourcePaths: ['BP/folder/live.json'],
    source: 'unsaved source',
    revision: 1,
    dirty: false,
    flushEdits: async () => {},
    snapshot: () => live
  }
  const documentsWithin = (folder: string) =>
    documentPathSuffix(live.path, folder) === null ? [] : [live]
  const documents = {
    controller,
    remapPath,
    closeDeleted: close,
    resources: {
      forPath: () => [],
      within: () => [],
      reserveMove: async () => () => {},
      documentsWithin
    },
    isDirtyNow: () => live.dirty,
    unsavedWork: {
      filesNow: ({ paths: [folder] }: { paths: [string] }) =>
        live.dirty ? documentsWithin(folder) : []
    },
    getResource: (path: string) => (path === live.path ? live : undefined),
    readResourceSource: vi.fn(async (path: string) =>
      path.endsWith('live.json') ? 'unsaved source' : undefined
    )
  } as unknown as WorkspaceDocuments
  const notifyWorkspaceFileChange = vi.fn(async (_path: string, _source: string | null) => {})
  const fileListChanged = vi.fn()
  const updateReferences = vi.fn(async () => true)
  const updateFileReferences = vi.fn(async (_from: string, _to: string) => updateReferences)
  const toast = { add: vi.fn() }
  const operations = useFileMutations({
    lifetime: createProjectLifetime(project, documents),
    documents,
    publisher: {
      scheduleWatchBuild: vi.fn(),
      captureFileChangeNotifications: () => (path, source) =>
        notifyWorkspaceFileChange(path, source?.toString() ?? null),
      fileListChanged
    },
    updateFileReferences,
    toast
  })
  return {
    project,
    live,
    unsavedNow: () => new DiscardedEdits(documents.unsavedWork.filesNow({ paths: [live.path] })),
    documents,
    ...operations,
    rename,
    remove,
    readText,
    applyChanges,
    remapPath,
    close,
    notifyWorkspaceFileChange,
    updateFileReferences,
    updateReferences,
    toast,
    fileListChanged
  }
}

describe('shared file mutations', () => {
  it('deletes a file with unsaved changes only if they may be discarded', async () => {
    const f = fixture()
    const { path } = f.live
    f.live.dirty = true
    await expect(f.applyExplorerMutation({ kind: 'delete', path })).rejects.toThrow(
      'BP/folder/live.json has unsaved changes. Save or revert them first.'
    )
    expect(f.remove).not.toHaveBeenCalled()
    const discarded = f.unsavedNow()
    await f.applyExplorerMutation({ kind: 'delete', path, discarded })
    expect(f.remove).toHaveBeenCalledOnce()
    expect(f.close).toHaveBeenCalledExactlyOnceWith(path, discarded)
  })

  it('copies the file itself while its editor has nothing newer', async () => {
    const f = fixture()
    const path = 'BP/folder/live.json'
    const fs = f.project.projectNow()!.fs
    // If a tab couldn't read its file, its text is empty.
    const unread = { snapshot: () => ({ source: '', revision: 0, dirty: false }) }
    Object.assign(f.documents, { getResource: () => unread })
    await f.applyExplorerMutation({ kind: 'copy', path, to: 'BP/copy.json' })
    expect(fs.copy).toHaveBeenCalledExactlyOnceWith(path, 'BP/copy.json')
    expect(fs.createFile).not.toHaveBeenCalled()
  })

  it('finishes a copy whose text cannot be read', async () => {
    const f = fixture()
    f.readText.mockRejectedValue(new Error('The file is not UTF-8'))
    await f.applyExplorerMutation({ kind: 'copy', path: 'BP/old.json', to: 'BP/copy.json' })
    expect(f.fileListChanged).toHaveBeenCalledOnce()
    expect(f.toast.add).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ description: expect.stringContaining('not UTF-8') })
    )
  })

  it('publishes unsaved source when Explorer renames an open file', async () => {
    const f = fixture()
    await f.applyExplorerMutation({
      kind: 'rename',
      path: 'BP/folder/live.json',
      to: 'BP/folder/new.json'
    })
    expect(f.rename).toHaveBeenCalledWith('BP/folder/live.json', 'BP/folder/new.json')
    expect(f.readText).not.toHaveBeenCalled()
    expect(f.notifyWorkspaceFileChange).toHaveBeenCalledWith('BP/folder/new.json', 'unsaved source')
    expect(f.remapPath).toHaveBeenCalledWith('BP/folder/live.json', 'BP/folder/new.json', [
      ['salp/animation-curves/BP/folder/live.json', 'salp/animation-curves/BP/folder/new.json'],
      ['art/layers/BP/folder/live.json.layers', 'art/layers/BP/folder/new.json.layers']
    ])
  })

  it('publishes what is typed while another change of the session holds up a rename', async () => {
    const f = fixture()
    const other = Promise.withResolvers<void>()
    const { session } = f.project.projectNow()!
    const turn = projectChanges(session).publish(
      { fs: {} as never, notifyLsp: () => other.promise },
      [{ kind: 'add', path: 'hold.png' }]
    )
    const renaming = f.applyExplorerMutation({
      kind: 'rename',
      path: 'BP/folder/live.json',
      to: 'BP/folder/new.json'
    })
    await vi.waitFor(() => expect(f.live.path).toBe('BP/folder/new.json'))
    await new Promise(resolve => setTimeout(resolve))
    Object.assign(f.live, { source: 'typed during the rename', dirty: true })
    expect(f.applyChanges).not.toHaveBeenCalled()
    other.resolve()
    await Promise.all([turn, renaming])
    expect(f.applyChanges).toHaveBeenCalledExactlyOnceWith([
      { path: 'BP/folder/live.json', kind: 'remove' },
      { path: 'BP/folder/new.json', kind: 'overlay', source: 'typed during the rename' }
    ])
  })

  it('leaves open files at their new path when only the workspace update fails', async () => {
    const f = fixture()
    f.applyChanges.mockRejectedValueOnce(new Error('index unavailable'))
    await expect(
      f.applyExplorerMutation({ kind: 'rename', path: 'BP/folder', to: 'BP/moved' })
    ).rejects.toThrow(/Filesystem rename succeeded.*index unavailable/)
    expect(f.live.path).toBe('BP/moved/live.json')
    expect(f.remapPath).toHaveBeenCalledExactlyOnceWith('BP/folder', 'BP/moved', expect.any(Array))
    expect(f.rename.mock.invocationCallOrder[0]).toBeLessThan(
      f.remapPath.mock.invocationCallOrder[0]!
    )
    expect(f.remapPath.mock.invocationCallOrder[0]).toBeLessThan(
      f.applyChanges.mock.invocationCallOrder[0]!
    )
  })

  it('publishes every file in a renamed folder at its new path', async () => {
    const f = fixture()
    const files = ['live.json', 'sub/closed.json', 'sub/image.png']
    const all = ['BP/folder', 'BP/moved'].flatMap(folder => files.map(file => `${folder}/${file}`))
    Object.assign(f.project.projectNow()!.fs, {
      list: async (folder: string) => listFiles(all, folder)
    })
    f.live.dirty = true
    await f.applyExplorerMutation({ kind: 'rename', path: 'BP/folder', to: 'BP/moved' })
    expect(f.notifyWorkspaceFileChange.mock.calls).toEqual([
      ['BP/folder/live.json', null],
      ['BP/moved/live.json', 'unsaved source'],
      ['BP/folder', null],
      ['BP/moved/sub/closed.json', 'saved source'],
      ['BP/moved/sub/image.png', '']
    ])
    // The folder itself is not a file of the build.
    expect(f.applyChanges).toHaveBeenCalledWith([
      { path: 'BP/folder', kind: 'rescan' },
      { path: 'BP/moved', kind: 'rescan' },
      { path: 'BP/folder/live.json', kind: 'remove' },
      { path: 'BP/moved/live.json', kind: 'overlay', source: 'unsaved source' }
    ])
  })

  it.each([true, false])(
    'keeps moved folder contents indexed after a rejected publication (open=%s)',
    async open => {
      const f = fixture()
      const { session, fs } = f.project.projectNow()!
      Object.assign(session, { build: vi.fn(async () => ({})) })
      if (!open) f.live.path = 'unrelated.json'
      const files = ['live.json', 'sub/closed.json', 'sub/image.png']
      const all = ['BP/folder', 'BP/moved'].flatMap(folder =>
        files.map(file => `${folder}/${file}`)
      )
      Object.assign(fs, { list: async (folder: string) => listFiles(all, folder) })
      f.live.dirty = true
      f.applyChanges.mockRejectedValueOnce(new Error('offline'))
      await expect(
        f.applyExplorerMutation({ kind: 'rename', path: 'BP/folder', to: 'BP/moved' })
      ).rejects.toThrow(/offline/)
      const changes = projectChanges(session)
      await changes.session.build(undefined, { tracked: true })
      await changes.session.build(undefined, { tracked: true })
      const calls = f.notifyWorkspaceFileChange.mock.calls
      expect(calls).toContainEqual(['BP/folder', null])
      expect(calls).toContainEqual(['BP/moved/live.json', open ? 'unsaved source' : 'saved source'])
      expect(calls).toContainEqual(['BP/moved/sub/closed.json', 'saved source'])
      expect(calls).toContainEqual(['BP/moved/sub/image.png', ''])
      expect(calls).toHaveLength(open ? 5 : 4)
      if (!open) expect(session.build).toHaveBeenNthCalledWith(1, undefined, { tracked: false })
    }
  )

  it('does not read a world into the language index when it moves', async () => {
    const f = fixture()
    const readText = vi.fn(async () => '')
    Object.assign(f.project.projectNow()!.fs, {
      readText,
      list: async (folder: string) =>
        listFiles(['worlds/old/db/000005.ldb', 'worlds/new/db/000005.ldb'], folder)
    })
    await f.applyExplorerMutation({ kind: 'rename', path: 'worlds/old', to: 'worlds/new' })
    expect(readText).not.toHaveBeenCalled()
    expect(f.notifyWorkspaceFileChange.mock.calls).toEqual([['worlds/old', null]])
  })

  it('keeps configured nested worlds out of publications when copying and creating files', async () => {
    const f = fixture()
    vi.mocked(configuredWorldDirectories).mockResolvedValue(['maps/worlds'])
    const world = 'maps/worlds/demo'
    const path = world + '/world_behavior_packs.json'
    const image = world + '/world_icon.jpeg'
    Object.assign(f.project.projectNow()!.fs, {
      readText: async () => '[]',
      list: async (folder: string) => listFiles(['old/', path, image], folder)
    })
    await f.applyExplorerMutation({ kind: 'copy', path: 'old', to: world })
    await f.applyExplorerMutation({ kind: 'mkdir', path: world + '/db' })
    await f.applyExplorerMutation({ kind: 'create', path, content: '[]' })
    await f.applyExplorerMutation({ kind: 'create', path: image, content: '' })
    expect(f.toast.add).not.toHaveBeenCalled()
    expect(f.applyChanges).not.toHaveBeenCalled()
    expect(f.notifyWorkspaceFileChange).not.toHaveBeenCalled()
    await f.applyExplorerMutation({
      kind: 'create',
      path: 'BP/functions/worlds/start.mcfunction',
      content: '[]'
    })
    expect(f.notifyWorkspaceFileChange).toHaveBeenCalledWith(
      'BP/functions/worlds/start.mcfunction',
      '[]'
    )
  })

  it.each([
    ['RP/old.png', 'RP/new.png', ''],
    ['BP/folder', 'BP/moved', '/sub/image.png']
  ])('moves a dirty binary overlay with %s in the same revision', async (path, to, suffix) => {
    const f = fixture()
    const sources = f.documents.controller.sources
    sources.set(path + suffix, new Uint8Array([1, 2]))
    sources.set('unrelated.png', new Uint8Array([3]))
    await f.applyExplorerMutation({ kind: 'rename', path, to })
    expect(f.applyChanges).toHaveBeenCalledTimes(1)
    expect(f.applyChanges).toHaveBeenCalledWith(
      expect.arrayContaining([
        { kind: 'remove', path: path + suffix },
        { kind: 'binary-overlay', path: to + suffix, bytes: new Uint8Array([1, 2]) }
      ])
    )
    expect(f.applyChanges).not.toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ path: 'unrelated.png' })])
    )
  })

  it.each([true, false])('retries a rejected move before a build (tracked=%s)', async tracked => {
    const f = fixture()
    const { session } = f.project.projectNow()!
    const build = vi.fn(async () => ({}))
    Object.assign(session, { build })
    const changes = projectChanges(session)
    const sources = f.documents.controller.sources
    const path = 'RP/old.png'
    const to = 'RP/new.png'
    sources.set(path, new Uint8Array([1]))
    f.applyChanges.mockRejectedValueOnce(new Error('offline'))
    await expect(f.applyExplorerMutation({ kind: 'rename', path, to })).rejects.toThrow(/offline/)
    sources.set(to, new Uint8Array([2]))
    f.applyChanges.mockRejectedValueOnce(new Error('still offline'))
    await expect(changes.session.build(undefined, { tracked })).rejects.toThrow('still offline')
    expect(build).not.toHaveBeenCalled()
    await changes.session.build(undefined, { tracked })
    expect(f.applyChanges).toHaveBeenLastCalledWith([
      { kind: 'remove', path },
      { kind: 'binary-overlay', path: to, bytes: new Uint8Array([2]) }
    ])
    await changes.session.build(undefined, { tracked })
    expect(f.applyChanges).toHaveBeenCalledTimes(3)
    expect(f.notifyWorkspaceFileChange.mock.calls).toEqual([
      [path, null],
      [to, '']
    ])
  })

  it('indexes the moved draft once when a build retries the move', async () => {
    const f = fixture()
    const { session } = f.project.projectNow()!
    Object.assign(session, { build: vi.fn(async () => ({})) })
    f.live.dirty = true
    const path = f.live.path
    const to = 'BP/moved.json'
    f.applyChanges.mockRejectedValueOnce(new Error('offline'))
    await expect(f.applyExplorerMutation({ kind: 'rename', path, to })).rejects.toThrow(/offline/)
    const changes = projectChanges(session)
    await changes.session.build()
    await changes.session.build()
    expect(f.notifyWorkspaceFileChange.mock.calls).toEqual([
      [path, null],
      [to, f.live.source]
    ])
  })

  it.each([true, false])(
    'keeps the later edit when retrying a move (edit rejected=%s)',
    async rejected => {
      const f = fixture()
      const { session } = f.project.projectNow()!
      Object.assign(session, { build: vi.fn(async () => ({})) })
      const changes = projectChanges(session)
      f.live.dirty = true
      const path = f.live.path
      const to = 'BP/moved.json'
      f.applyChanges.mockRejectedValueOnce(new Error('offline'))
      await expect(f.applyExplorerMutation({ kind: 'rename', path, to })).rejects.toThrow(/offline/)
      const newer = { kind: 'overlay' as const, path: to, source: 'latest' }
      if (rejected) {
        f.applyChanges.mockRejectedValueOnce(new Error('still offline'))
        await expect(changes.session.applyChanges([newer])).rejects.toThrow('still offline')
      } else await changes.session.applyChanges([newer])
      await changes.session.build()
      expect(f.applyChanges).toHaveBeenLastCalledWith([{ kind: 'remove', path }, newer])
      expect(f.notifyWorkspaceFileChange.mock.calls).toEqual([
        [path, null],
        [to, newer.source]
      ])
    }
  )

  it('finds the files naming a renamed file before it moves, and updates them after', async () => {
    const f = fixture()
    await f.applyUserMutation({ kind: 'rename', path: 'RP/old.png', to: 'RP/new.png' })
    expect(f.updateFileReferences).toHaveBeenCalledWith('RP/old.png', 'RP/new.png')
    expect(f.updateFileReferences.mock.invocationCallOrder[0]).toBeLessThan(
      f.rename.mock.invocationCallOrder[0]!
    )
    expect(f.remapPath.mock.invocationCallOrder[0]).toBeLessThan(
      f.updateReferences.mock.invocationCallOrder[0]!
    )
    expect(f.toast.add).not.toHaveBeenCalled()
    f.updateReferences.mockResolvedValue(false)
    await f.applyUserMutation({ kind: 'rename', path: 'RP/old.png', to: 'RP/new.png' })
    expect(f.toast.add).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ title: 'References were not updated' })
    )
  })

  it('still renames, and says so, when references cannot be updated', async () => {
    const f = fixture()
    f.updateFileReferences.mockRejectedValueOnce(new Error('No language service'))
    await f.applyUserMutation({ kind: 'rename', path: 'RP/old.png', to: 'RP/new.png' })
    expect(f.rename).toHaveBeenCalledOnce()
    expect(f.toast.add).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'References were not updated' })
    )
  })

  it('reports a rejected reference edit separately from a successful move', async () => {
    const f = fixture()
    f.updateReferences.mockRejectedValueOnce(new Error('File changed'))
    await f.applyUserMutation({ kind: 'rename', path: 'old.ts', to: 'new.ts' })
    expect(f.remapPath).toHaveBeenCalledWith('old.ts', 'new.ts', expect.any(Array))
    expect(f.toast.add).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ title: 'References were not updated', description: 'File changed' })
    )
  })

  it('leaves the files naming it alone when the file could not move', async () => {
    const f = fixture()
    const refused = new Error('Destination is occupied')
    f.rename.mockRejectedValue(refused)
    await expect(
      f.applyUserMutation({ kind: 'rename', path: 'RP/old.png', to: 'RP/new.png' })
    ).rejects.toBe(refused)
    expect(f.remapPath).not.toHaveBeenCalled()
    expect(f.updateReferences).not.toHaveBeenCalled()
    expect(f.toast.add).not.toHaveBeenCalled()
  })

  it('updates the references when the file moved and only the workspace update failed', async () => {
    const f = fixture()
    f.applyChanges.mockRejectedValueOnce(new Error('index unavailable'))
    await f.applyUserMutation({ kind: 'rename', path: 'BP/old.json', to: 'BP/new.json' })
    expect(f.toast.add).toHaveBeenCalledWith(
      expect.objectContaining({
        description: expect.stringMatching(/Filesystem rename succeeded.*index unavailable/)
      })
    )
    expect(f.updateReferences).toHaveBeenCalledOnce()
  })

  it('does not rename in a project opened while references were updated', async () => {
    const f = fixture()
    f.updateFileReferences.mockImplementationOnce(async () => {
      f.project.select(() => ({ ...f.project.projectNow()! }))
      return f.updateReferences
    })
    await expect(
      f.applyUserMutation({ kind: 'rename', path: 'RP/old.png', to: 'RP/new.png' })
    ).rejects.toThrow(/stale/)
    expect(f.rename).not.toHaveBeenCalled()
  })

  it('preserves open descendant overlays when renaming a directory', async () => {
    const f = fixture()
    Object.assign(f.project.projectNow()!.fs, {
      list: async (folder: string) => listFiles(['BP/folder/live.json', 'BP/moved/'], folder)
    })
    await f.applyExplorerMutation({ kind: 'rename', path: 'BP/folder', to: 'BP/moved' })
    expect(f.notifyWorkspaceFileChange).toHaveBeenCalledWith('BP/moved/live.json', 'unsaved source')
    expect(f.remapPath).toHaveBeenCalledWith('BP/folder', 'BP/moved', [
      ['salp/animation-curves/BP/folder', 'salp/animation-curves/BP/moved'],
      ['art/layers/BP/folder', 'art/layers/BP/moved']
    ])
  })

  it('keeps open documents bound when disk succeeds but publication fails', async () => {
    const f = fixture()
    f.applyChanges.mockRejectedValueOnce(new Error('index unavailable'))
    await expect(
      f.applyExplorerMutation({ kind: 'delete', path: 'BP/folder/live.json' })
    ).rejects.toThrow(/workspace update failed/)
    expect(f.remove).toHaveBeenCalledOnce()
    expect(f.close).not.toHaveBeenCalled()
    expect(f.fileListChanged).not.toHaveBeenCalled()
  })
})

it('publishes the text already supplied by a create without reading it back', async () => {
  const f = fixture()
  await f.applyExplorerMutation({ kind: 'create', path: 'BP/a.json', content: '{}' })
  expect(f.readText).not.toHaveBeenCalled()
  expect(f.notifyWorkspaceFileChange).toHaveBeenCalledExactlyOnceWith('BP/a.json', '{}')
  expect(f.fileListChanged).toHaveBeenCalledOnce()
})

it('rejects a move across activations of the same project while checking references', async () => {
  const f = fixture()
  f.updateFileReferences.mockImplementationOnce(async () => {
    f.documents.controller.close()
    return f.updateReferences
  })
  await expect(f.applyUserMutation({ kind: 'rename', path: 'a', to: 'b' })).rejects.toThrow(/stale/)
  expect(f.rename).not.toHaveBeenCalled()
})

it('drops delayed create IO after switching projects, without invoking the old build or new LSP', async () => {
  const f = fixture()
  const wait = Promise.withResolvers<void>()
  const create = vi.mocked(f.project.projectNow()!.fs.createFile)
  create.mockReturnValueOnce(wait.promise)
  const pending = f.applyExplorerMutation({ kind: 'create', path: 'BP/new.json', content: '{}' })
  await vi.waitFor(() => expect(create).toHaveBeenCalledOnce())
  f.project.select(() => ({ ...f.project.projectNow()! }))
  wait.resolve()
  await expect(pending).rejects.toThrow(/stale/)
  expect(f.applyChanges).not.toHaveBeenCalled()
  expect(f.notifyWorkspaceFileChange).not.toHaveBeenCalled()
  expect(f.fileListChanged).not.toHaveBeenCalled()
})

it('drops late build publication during a project switch', async () => {
  const f = fixture()
  let complete!: () => void
  f.applyChanges.mockImplementation(
    () =>
      new Promise(resolve => {
        complete = () => resolve({ revision: 7 })
      })
  )
  const pending = f.applyExplorerMutation({ kind: 'create', path: 'BP/new.json', content: '{}' })
  await vi.waitFor(() => expect(complete).toBeTypeOf('function'))
  f.project.select(() => ({ ...f.project.projectNow()! }))
  complete()
  await expect(pending).rejects.toThrow(/stale/)
  expect(f.notifyWorkspaceFileChange).not.toHaveBeenCalled()
  expect(f.fileListChanged).not.toHaveBeenCalled()
})

it('acknowledges restored files only after canonical rescan and analysis publication', async () => {
  const f = fixture()
  await f.applyExplorerMutation({
    kind: 'rescan',
    path: 'restored.json'
  })
  expect(f.applyChanges).toHaveBeenCalledOnce()
  expect(f.notifyWorkspaceFileChange).toHaveBeenCalledWith('restored.json', 'saved source')
  expect(f.fileListChanged).toHaveBeenCalledOnce()
  expect(f.close).not.toHaveBeenCalled()
  expect(f.remapPath).not.toHaveBeenCalled()
})

it('propagates failed restore publication so the verified Trash copy remains recoverable', async () => {
  const f = fixture()
  f.applyChanges.mockRejectedValueOnce(new Error('restore index unavailable'))
  await expect(
    f.applyExplorerMutation({
      kind: 'rescan',
      path: 'restored.json'
    })
  ).rejects.toThrow('restore index unavailable')
  expect(f.notifyWorkspaceFileChange).not.toHaveBeenCalled()
  expect(f.fileListChanged).not.toHaveBeenCalled()
  expect(f.close).not.toHaveBeenCalled()
})

it('forwards canonical Delete cancellation to retention before source removal', async () => {
  const f = fixture()
  vi.mocked(trashProjectPath).mockImplementationOnce(async (_fs, _path, options) => {
    expect(options?.isCurrent?.()).toBe(false)
    throw new Error('Project trash operation is stale or cancelled.')
  })
  await expect(
    f.applyExplorerMutation({
      kind: 'delete',
      path: 'BP/folder/live.json',
      isCurrent: () => false
    })
  ).rejects.toThrow('stale or cancelled')
  expect(f.remove).not.toHaveBeenCalled()
  expect(f.applyChanges).not.toHaveBeenCalled()
  expect(f.close).not.toHaveBeenCalled()
})

it('puts the file back and releases every destination when moving its curves fails', async () => {
  const f = fixture()
  const curves = 'salp/animation-curves/old.ts'
  const release = vi.fn()
  const reserveMove = vi.fn(async () => release)
  Object.assign(f.documents.resources, { reserveMove })
  Object.assign(f.project.projectNow()!.fs, {
    list: async (folder: string) => listFiles(['old.ts', curves], folder),
    exists: async (path: string) => path === curves
  })
  f.rename.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('locked'))
  await expect(
    f.applyUserMutation({ kind: 'rename', path: 'old.ts', to: 'new.ts' })
  ).rejects.toThrow('locked')
  expect(f.rename.mock.calls).toEqual([
    ['old.ts', 'new.ts'],
    [curves, 'salp/animation-curves/new.ts'],
    ['new.ts', 'old.ts']
  ])
  expect(reserveMove).toHaveBeenCalledExactlyOnceWith(
    [
      ['old.ts', 'new.ts'],
      [curves, 'salp/animation-curves/new.ts'],
      ['art/layers/old.ts.layers', 'art/layers/new.ts.layers']
    ],
    expect.any(Function)
  )
  expect(release).toHaveBeenCalledOnce()
  expect(f.remapPath).not.toHaveBeenCalled()
  expect(f.updateReferences).not.toHaveBeenCalled()
  expect(f.applyChanges).not.toHaveBeenCalled()
})

it('indexes the saved text if the editor cannot flush during a rescan', async () => {
  const f = fixture()
  f.live.flushEdits = async () => {
    throw new Error('Busy')
  }
  await f.applyExplorerMutation({ kind: 'rescan', path: f.live.path })
  expect(f.notifyWorkspaceFileChange).toHaveBeenCalledWith(f.live.path, 'saved source')
})

it('retries a folder that was temporarily unreadable after a move', async () => {
  const f = fixture()
  let attempts = 0
  Object.assign(f.project.projectNow()!.fs, {
    list: async (folder: string) => {
      if (folder === 'BP/moved/sub' && !attempts++) throw new Error('Busy')
      return listFiles(['BP/folder/live.json', 'BP/moved/sub/closed.json'], folder)
    }
  })
  await f.applyExplorerMutation({ kind: 'rename', path: 'BP/folder', to: 'BP/moved' })
  expect(f.notifyWorkspaceFileChange).toHaveBeenCalledWith(
    'BP/moved/sub/closed.json',
    'saved source'
  )
  expect(attempts).toBe(2)
})
it('removes the actual old document path when the folder spelling differs', async () => {
  const f = fixture()
  f.live.path = './BP/folder/live.json'
  Object.assign(f.project.projectNow()!.fs, {
    list: async (folder: string) => listFiles(['BP/folder/live.json', 'BP/moved/live.json'], folder)
  })
  await f.applyExplorerMutation({ kind: 'rename', path: 'BP/folder', to: 'BP/moved' })
  expect(f.notifyWorkspaceFileChange).toHaveBeenCalledWith('./BP/folder/live.json', null)
})

it('indexes readable siblings and reports a permanently locked folder after a move', async () => {
  const f = fixture()
  Object.assign(f.project.projectNow()!.fs, {
    list: async (folder: string) => {
      if (folder === 'BP/moved/sub') throw new Error('Locked')
      return listFiles(['BP/folder/live.json', 'BP/moved/sub/x.json', 'BP/moved/y.json'], folder)
    }
  })
  await f.applyUserMutation({ kind: 'rename', path: 'BP/folder', to: 'BP/moved' })
  expect(f.toast.add).toHaveBeenCalledWith(
    expect.objectContaining({
      description: expect.stringMatching(/Filesystem rename succeeded.*Locked/)
    })
  )
  expect(f.notifyWorkspaceFileChange).toHaveBeenCalledWith('BP/moved/y.json', 'saved source')
  expect(f.updateReferences).toHaveBeenCalledOnce()
  expect(f.live.path).toBe('BP/moved/live.json')
})

it('refreshes the explorer and reports a locked subtree after a committed cut', async () => {
  const f = fixture()
  Object.assign(f.project.projectNow()!.fs, {
    list: async (folder: string) => {
      if (folder === 'BP/moved/sub') throw new Error('Locked')
      return listFiles(['BP/folder/live.json', 'BP/moved/sub/x.json'], folder)
    }
  })
  await f.applyUserMutation({ kind: 'rename', path: 'BP/folder', to: 'BP/moved' })
  expect(f.fileListChanged).toHaveBeenCalledOnce()
  expect(f.toast.add).toHaveBeenCalledWith(
    expect.objectContaining({ description: expect.stringContaining('Locked') })
  )
  expect(f.updateReferences).toHaveBeenCalledOnce()
})

it('retries a moved text file without announcing an empty source', async () => {
  const f = fixture()
  f.readText.mockRejectedValueOnce(new Error('Busy'))
  await f.applyUserMutation({ kind: 'rename', path: 'BP/old.json', to: 'BP/new.json' })
  expect(f.readText).toHaveBeenCalledTimes(2)
  expect(f.notifyWorkspaceFileChange.mock.calls).toEqual([
    ['BP/old.json', null],
    ['BP/new.json', 'saved source']
  ])
})

it('keeps unknown binary paths and omits locked text while indexing a moved folder', async () => {
  const f = fixture()
  Object.assign(f.project.projectNow()!.fs, {
    list: async (folder: string) =>
      listFiles(['BP/folder/live.json', 'BP/moved/x.json', 'BP/moved/y.raw'], folder)
  })
  f.readText.mockRejectedValue(new Error('Unreadable'))
  await f.applyUserMutation({ kind: 'rename', path: 'BP/folder', to: 'BP/moved' })
  expect(f.readText).toHaveBeenCalledTimes(3)
  expect(f.notifyWorkspaceFileChange).not.toHaveBeenCalledWith('BP/moved/x.json', '')
  expect(f.notifyWorkspaceFileChange).toHaveBeenCalledWith('BP/moved/y.raw', '')
  expect(f.toast.add).toHaveBeenCalledOnce()
})

it('removes the old name without inventing text for a persistently locked file', async () => {
  const f = fixture()
  f.readText.mockRejectedValue(new Error('Locked'))
  await f.applyUserMutation({ kind: 'rename', path: 'BP/old.json', to: 'BP/new.json' })
  expect(f.readText).toHaveBeenCalledTimes(2)
  expect(f.notifyWorkspaceFileChange.mock.calls).toEqual([['BP/old.json', null]])
  expect(f.toast.add).toHaveBeenCalledOnce()
})

it('retries a locked folder even if a sibling text file stays unreadable', async () => {
  const f = fixture()
  let attempts = 0
  Object.assign(f.project.projectNow()!.fs, {
    list: async (folder: string) => {
      if (folder === 'BP/moved/sub' && !attempts++) throw new Error('Busy')
      return listFiles(
        ['BP/folder/live.json', 'BP/moved/busy.json', 'BP/moved/sub/readable.json'],
        folder
      )
    }
  })
  f.readText.mockRejectedValueOnce(new Error('Busy')).mockRejectedValueOnce(new Error('Busy'))
  await f.applyUserMutation({ kind: 'rename', path: 'BP/folder', to: 'BP/moved' })
  expect(f.notifyWorkspaceFileChange).toHaveBeenCalledWith(
    'BP/moved/sub/readable.json',
    'saved source'
  )
  expect(f.toast.add).toHaveBeenCalledOnce()
})

it('finishes the explorer and references if a remap observer throws after commit', async () => {
  const f = fixture()
  f.live.dirty = true
  Object.assign(f.project.projectNow()!.fs, {
    list: async (folder: string) =>
      listFiles(['BP/folder/live.json', 'BP/moved/closed.json'], folder)
  })
  const remap = f.remapPath.getMockImplementation()!
  f.remapPath.mockImplementationOnce((...args) => {
    remap(...args)
    throw new Error('Observer failed')
  })
  await f.applyUserMutation({ kind: 'rename', path: 'BP/folder', to: 'BP/moved' })
  expect(f.applyChanges).toHaveBeenCalledWith(
    expect.arrayContaining([
      { kind: 'remove', path: 'BP/folder/live.json' },
      { kind: 'overlay', path: 'BP/moved/live.json', source: f.live.source }
    ])
  )
  expect(f.notifyWorkspaceFileChange).toHaveBeenCalledWith('BP/moved/closed.json', 'saved source')
  expect(f.rename).toHaveBeenCalledOnce()
  expect(f.fileListChanged).toHaveBeenCalledOnce()
  expect(f.updateReferences).toHaveBeenCalledOnce()
  expect(f.toast.add).toHaveBeenCalledWith(
    expect.objectContaining({ description: expect.stringContaining('Observer failed') })
  )
})

it('keeps the first move error if publication also fails', async () => {
  const f = fixture()
  const failure = new Error('Listener failed')
  f.remapPath.mockReturnValueOnce({ drafts: [], errors: [failure] })
  f.applyChanges.mockRejectedValueOnce(new Error('offline'))
  await expect(
    f.applyExplorerMutation({ kind: 'rename', path: 'old.ts', to: 'new.ts' })
  ).rejects.toMatchObject({ cause: failure })
  expect(f.applyChanges).toHaveBeenCalledOnce()
})

it('stops publication when a move listener switches projects', async () => {
  const f = fixture()
  f.remapPath.mockImplementationOnce(() => {
    f.project.select(() => ({ ...f.project.projectNow()! }))
    return { drafts: [], errors: [] }
  })
  await expect(
    f.applyUserMutation({ kind: 'rename', path: 'BP/folder', to: 'BP/moved' })
  ).rejects.toThrow(/stale/)
  expect(f.applyChanges).not.toHaveBeenCalled()
  expect(f.notifyWorkspaceFileChange).not.toHaveBeenCalled()
  expect(f.updateReferences).not.toHaveBeenCalled()
  expect(f.fileListChanged).not.toHaveBeenCalled()
})

it('indexes the latest editor text after a slower sibling finishes reading', async () => {
  const f = fixture()
  const gate = Promise.withResolvers<string>()
  const flushed = Promise.withResolvers<void>()
  f.live.flushEdits = async () => flushed.resolve()
  Object.assign(f.project.projectNow()!.fs, {
    list: async (folder: string) =>
      listFiles(['BP/folder/live.json', 'BP/folder/slow.json'], folder),
    readText: async (path: string) => (path.endsWith('slow.json') ? gate.promise : 'disk')
  })
  const scan = f.applyExplorerMutation({ kind: 'rescan', path: 'BP/folder' })
  await flushed.promise
  await new Promise(resolve => setTimeout(resolve))
  f.live.source = 'latest'
  gate.resolve('sibling')
  await scan
  expect(f.notifyWorkspaceFileChange).toHaveBeenCalledWith(f.live.path, 'latest')
})

it('releases destinations for remap and saves for reference edits after indexing fails', async () => {
  const f = fixture()
  const order: string[] = []
  Object.assign(f.documents.resources, {
    reserveMove: async () => () => order.push('destinations')
  })
  f.remapPath.mockImplementationOnce(() => {
    order.push('remap')
    return { drafts: [], errors: [] }
  })
  f.notifyWorkspaceFileChange.mockImplementationOnce(async () => {
    order.push('index')
    throw new Error('offline')
  })
  f.updateReferences.mockImplementationOnce(async () => {
    await f.documents.controller.waitForWrites()
    order.push('references')
    return true
  })
  await f.applyUserMutation({ kind: 'rename', path: 'old.ts', to: 'new.ts' })
  expect(order).toEqual(['destinations', 'remap', 'index', 'references'])
  expect(f.fileListChanged).toHaveBeenCalledOnce()
})

it('refreshes and edits references if reading open documents fails after the disk move', async () => {
  const f = fixture()
  Object.assign(f.documents.resources, {
    documentsWithin: (folder: string) => {
      if (folder === 'old.ts') throw new Error('Editor unavailable')
      return []
    }
  })
  await f.applyUserMutation({ kind: 'rename', path: 'old.ts', to: 'new.ts' })
  expect(f.remapPath).toHaveBeenCalledOnce()
  expect(f.rename).toHaveBeenCalledOnce()
  expect(f.fileListChanged).toHaveBeenCalledOnce()
  expect(f.updateReferences).toHaveBeenCalledOnce()
  expect(f.toast.add).toHaveBeenCalledWith(
    expect.objectContaining({
      description: expect.stringContaining('Editor unavailable')
    })
  )
})

it('retires old paths and publishes live siblings even when an edit flush rejects after the move', async () => {
  const f = fixture()
  f.live.dirty = true
  f.live.flushEdits = async () => {
    throw new Error('Pending edit failed')
  }
  Object.assign(f.project.projectNow()!.fs, {
    list: async (folder: string) =>
      listFiles(['BP/folder/live.json', 'BP/moved/closed.json'], folder)
  })
  await f.applyUserMutation({ kind: 'rename', path: 'BP/folder', to: 'BP/moved' })
  expect(f.toast.add).toHaveBeenCalledWith(
    expect.objectContaining({ description: expect.stringContaining('Pending edit failed') })
  )
  expect(f.applyChanges).toHaveBeenCalledWith(
    expect.arrayContaining([
      { kind: 'remove', path: 'BP/folder/live.json' },
      { kind: 'overlay', path: 'BP/moved/live.json', source: f.live.source }
    ])
  )
  expect(f.notifyWorkspaceFileChange).toHaveBeenCalledWith('BP/moved/closed.json', 'saved source')
})
