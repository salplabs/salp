import { createTestProjectWorkspace } from '../../test/projectWorkspace'

import { describe, expect, it, vi } from 'vite-plus/test'
import { configuredWorldDirectories } from '@salplabs/ide-runtime/browser/shell'
import { trashProjectPath } from '@salplabs/ide-runtime/browser/trash'
import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import { WorkspaceController } from '@salplabs/ide-core/workspace'
import { useIdeFileMutations } from './useIdeFileMutations'
import type { useIdeDocuments } from './useIdeDocuments'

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
    fs: { rename, remove, readText },
    session: { applyChanges }
  } as unknown as OpenedProject)
  const remapPath = vi.fn()
  const close = vi.fn()
  const controller = new WorkspaceController({
    resources: () => [],
    getDocument: () => undefined,
    retainDocument: () => {
      throw new Error('Unexpected retain')
    },
    readText
  })
  const documents = {
    controller,
    remapPath,
    close,
    files: () => [{ path: 'BP/folder/live.json', id: 'live' }],
    getByPath: vi.fn(() => ({ id: 'live' })),
    readResourceSource: vi.fn(async (path: string) =>
      path.endsWith('live.json') ? 'unsaved source' : undefined
    )
  } as unknown as ReturnType<typeof useIdeDocuments>
  const notifyWorkspaceFileChange = vi.fn(async (_path: string, _source: string | null) => {})
  const markProjectIndexDirty = vi.fn()
  const updateReferences = vi.fn(async () => true)
  const updateFileReferences = vi.fn(async (_from: string, _to: string) => updateReferences)
  const toast = { add: vi.fn() }
  const operations = useIdeFileMutations({
    workspace: project,
    documents,
    build: { scheduleWatchBuild: vi.fn() },
    captureFileChangeNotifications: () => (path, source) =>
      notifyWorkspaceFileChange(path, source?.toString() ?? null),
    updateFileReferences,
    markProjectIndexDirty,
    refreshGitStatusQuietly: vi.fn(),
    toast
  })
  return {
    project,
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
    markProjectIndexDirty
  }
}

describe('shared file mutations', () => {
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
    expect(f.remapPath).toHaveBeenCalledWith('BP/folder/live.json', 'BP/folder/new.json')
  })

  it('publishes every file in a renamed folder at its new path', async () => {
    const f = fixture()
    const listing: Record<string, { path: string; kind: string }[]> = {
      'BP/moved': [
        { path: 'BP/moved/live.json', kind: 'file' },
        { path: 'BP/moved/sub', kind: 'directory' }
      ],
      'BP/moved/sub': [
        { path: 'BP/moved/sub/closed.json', kind: 'file' },
        { path: 'BP/moved/sub/image.png', kind: 'file' }
      ]
    }
    Object.assign(f.project.currentProject()!.fs, {
      list: async (path: string) => {
        if (!listing[path]) throw new Error('Not a folder')
        return listing[path]
      }
    })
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

  it('does not read a world into the language index when it moves', async () => {
    const f = fixture()
    const readText = vi.fn(async () => '')
    Object.assign(f.project.currentProject()!.fs, {
      readText,
      list: async (path: string) => {
        if (path !== 'worlds/new') throw new Error('Not a folder')
        return [{ path: 'worlds/new/db/000005.ldb', kind: 'file' }]
      }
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
    Object.assign(f.project.currentProject()!.fs, {
      readText: async () => '[]',
      list: async () => [
        { path, kind: 'file' },
        { path: image, kind: 'file' }
      ]
    })
    await f.onExplorerMutated({ kind: 'copy', path: 'old', to: world })
    await f.onExplorerMutated({ kind: 'mkdir', path: world + '/db' })
    await f.onExplorerMutated({ kind: 'create', path })
    await f.onExplorerMutated({ kind: 'create', path: image })
    expect(f.toast.add).not.toHaveBeenCalled()
    expect(f.applyChanges).not.toHaveBeenCalled()
    expect(f.notifyWorkspaceFileChange).not.toHaveBeenCalled()
    await f.onExplorerMutated({ kind: 'create', path: 'BP/functions/worlds/start.mcfunction' })
    expect(f.notifyWorkspaceFileChange).toHaveBeenCalledWith(
      'BP/functions/worlds/start.mcfunction',
      '[]'
    )
  })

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
    expect(f.remapPath).toHaveBeenCalledWith('old.ts', 'new.ts')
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
    expect(f.updateReferences).not.toHaveBeenCalled()
    expect(f.toast.add).not.toHaveBeenCalled()
  })

  it('updates the references when the file moved and only the workspace update failed', async () => {
    const f = fixture()
    f.applyChanges.mockRejectedValueOnce(new Error('index unavailable'))
    await expect(
      f.applyUserMutation({ kind: 'rename', path: 'BP/old.json', to: 'BP/new.json' })
    ).rejects.toThrow('Filesystem rename succeeded')
    expect(f.updateReferences).toHaveBeenCalledOnce()
  })

  it('does not rename in a project opened while references were updated', async () => {
    const f = fixture()
    f.updateFileReferences.mockImplementationOnce(async () => {
      f.project.select(() => ({ ...f.project.currentProject()! }))
      return f.updateReferences
    })
    await expect(
      f.applyUserMutation({ kind: 'rename', path: 'RP/old.png', to: 'RP/new.png' })
    ).rejects.toThrow(/stale/)
    expect(f.rename).not.toHaveBeenCalled()
  })

  it('preserves open descendant overlays when renaming a directory', async () => {
    const f = fixture()
    await f.applyExplorerMutation({ kind: 'rename', path: 'BP/folder', to: 'BP/moved' })
    expect(f.notifyWorkspaceFileChange).toHaveBeenCalledWith('BP/moved/live.json', 'unsaved source')
    expect(f.remapPath).toHaveBeenCalledWith('BP/folder', 'BP/moved')
  })

  it('keeps open documents bound when disk succeeds but publication fails', async () => {
    const f = fixture()
    f.applyChanges.mockRejectedValueOnce(new Error('index unavailable'))
    await expect(
      f.applyExplorerMutation({ kind: 'delete', path: 'BP/folder/live.json' })
    ).rejects.toThrow(/workspace update failed/)
    expect(f.remove).toHaveBeenCalledOnce()
    expect(f.close).not.toHaveBeenCalled()
    expect(f.markProjectIndexDirty).not.toHaveBeenCalled()
  })
})

it('drops delayed create IO after switching projects, without invoking the old build or new LSP', async () => {
  const f = fixture()
  let finish!: (text: string) => void
  f.readText.mockImplementation(
    () =>
      new Promise(resolve => {
        finish = resolve
      })
  )
  const pending = f.onExplorerMutated({ kind: 'create', path: 'BP/new.json' })
  f.project.select(() => ({ ...f.project.currentProject()! }))
  finish('{}')
  await pending
  expect(f.applyChanges).not.toHaveBeenCalled()
  expect(f.notifyWorkspaceFileChange).not.toHaveBeenCalled()
  expect(f.markProjectIndexDirty).not.toHaveBeenCalled()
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
  const pending = f.onExplorerMutated({ kind: 'create', path: 'BP/new.json' })
  await vi.waitFor(() => expect(complete).toBeTypeOf('function'))
  f.project.select(() => ({ ...f.project.currentProject()! }))
  complete()
  await pending
  expect(f.notifyWorkspaceFileChange).not.toHaveBeenCalled()
  expect(f.markProjectIndexDirty).not.toHaveBeenCalled()
})

it('acknowledges restored files only after canonical rescan and analysis publication', async () => {
  const f = fixture()
  await f.onExplorerMutated({
    kind: 'copy',
    path: 'old.json',
    to: 'restored.json',
    requirePublication: true
  })
  expect(f.applyChanges).toHaveBeenCalledOnce()
  expect(f.notifyWorkspaceFileChange).toHaveBeenCalledWith('restored.json', 'saved source')
  expect(f.markProjectIndexDirty).toHaveBeenCalledOnce()
  expect(f.close).not.toHaveBeenCalled()
  expect(f.remapPath).not.toHaveBeenCalled()
})

it('propagates failed restore publication so the verified Trash copy remains recoverable', async () => {
  const f = fixture()
  f.applyChanges.mockRejectedValueOnce(new Error('restore index unavailable'))
  await expect(
    f.onExplorerMutated({
      kind: 'copy',
      path: 'old.json',
      to: 'restored.json',
      requirePublication: true
    })
  ).rejects.toThrow('restore index unavailable')
  expect(f.notifyWorkspaceFileChange).not.toHaveBeenCalled()
  expect(f.markProjectIndexDirty).not.toHaveBeenCalled()
  expect(f.close).not.toHaveBeenCalled()
})

it('forwards canonical Delete cancellation to retention before source removal', async () => {
  const f = fixture()
  vi.mocked(trashProjectPath).mockImplementationOnce(async (_fs, _path, options) => {
    expect(options?.isCurrent?.()).toBe(false)
    throw new Error('Project trash operation is stale or cancelled.')
  })
  await expect(
    f.applyExplorerMutation({ kind: 'delete', path: 'BP/folder/live.json', isCurrent: () => false })
  ).rejects.toThrow('stale or cancelled')
  expect(f.remove).not.toHaveBeenCalled()
  expect(f.applyChanges).not.toHaveBeenCalled()
  expect(f.close).not.toHaveBeenCalled()
})
