import { editorCatalog } from '../../../test/editors'
import type { ExplorerHost } from './explorerHost'
import { taskProgress } from '~/shell/taskProgress'
import { whenSettled } from '~/shared/settled'
import { listFiles } from '../../../test/listFiles'
import { createTestProjectWorkspace } from '../../../test/projectWorkspace'
import { createSignal, createRoot, flush } from '@solidjs/signals'

import { beforeEach, expect, it, vi } from 'vite-plus/test'
import { createEmptyDocuments } from '../../../test/emptyDocuments'
import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import { writeEntries } from '~/files/projectFiles'
import { captureProjectOperation } from '~/project/projectOperation'
import { createExplorerClipboardStore } from './explorerClipboard'
import type { FileTreeEntry } from './fileTree'
import { DiscardedEdits } from '~/workbench/resources/discardedEdits'
import type { useExplorerTree } from './useExplorerTree'
import { useExplorerCommands } from './useExplorerCommands'

const trashMocks = vi.hoisted(() => ({ list: vi.fn(), restore: vi.fn(), purge: vi.fn() }))
vi.mock('@salplabs/ide-runtime/browser/trash', async original => ({
  ...(await original<typeof import('@salplabs/ide-runtime/browser/trash')>()),
  listProjectTrash: trashMocks.list,
  restoreProjectTrash: trashMocks.restore,
  purgeProjectTrash: trashMocks.purge
}))
beforeEach(() => {
  trashMocks.list.mockReset().mockResolvedValue({
    entries: [
      {
        version: 1,
        id: 'old-item',
        path: 'a.json',
        kind: 'file',
        state: 'deleted',
        deletedAt: '2026-10-28T12:00:00Z'
      }
    ],
    problems: []
  })
  trashMocks.restore.mockReset().mockResolvedValue('a.json')
  trashMocks.purge.mockReset().mockResolvedValue(undefined)
})

const file = (path: string): FileTreeEntry => ({ path, name: path.split('/').pop()!, kind: 'file' })

function fixture(seedMembers?: NonNullable<ExplorerHost['featureGroups']>['seedMembers']) {
  const fs = {
    list: vi.fn(async (folder: string) =>
      listFiles(['a.json', 'from/a.json', 'from/b.json'], folder)
    ),
    exists: vi.fn(async (_path: string) => false),
    copy: vi.fn(async (_from: string, _to: string) => {}),
    createFile: vi.fn(async () => {}),
    createDirectory: vi.fn(async () => {}),
    writeBytes: vi.fn(async () => {})
  }
  const opened = { id: 'same-id', fs } as unknown as OpenedProject
  const project = createTestProjectWorkspace<OpenedProject | null>(opened)
  const { controller, documents } = createEmptyDocuments()
  const applied = vi.fn(
    async (_input: {
      kind: 'delete' | 'rename'
      path: string
      to?: string
      isCurrent?: () => boolean
    }) => {}
  )
  const notify = vi.fn()
  const openFile = vi.fn()
  const withFileGuard = vi.fn<ExplorerHost['withFileGuard']>(async (_paths, action) => {
    await action()
    return true
  })
  const host = {
    unsavedPaths: {},
    featureGroups: seedMembers ? { seedMembers } : undefined,
    get fs() {
      return project.projectNow()?.fs ?? null
    },
    get projectKey() {
      return project.projectNow()?.id
    },
    captureProjectOperation: () => captureProjectOperation(() => project.projectNow(), documents),
    applyMutation(change: Parameters<ExplorerHost['applyMutation']>[0]) {
      if (change.kind === 'rename' || change.kind === 'delete') return applied(change)
      const operation = captureProjectOperation(project.projectNow, documents)!
      return writeEntries(operation, documents, change, notify)
    },
    openFile,
    openEditors: [],
    withFileGuard
  } as unknown as ExplorerHost
  const refreshDirectories = vi.fn(async () => {})
  const expand = vi.fn(async () => {})
  const [pendingCreate, setPendingCreate] = createSignal(null)
  const [renamingPath, setRenamingPath] = createSignal(null)
  const [filterInput, setFilterInput] = createSignal('')
  const tree = {
    pendingCreate,
    setPendingCreate,
    renamingPath,
    setRenamingPath,
    filterInput,
    setFilterInput,
    siblingNames: () => [],
    findEntry: (path: string) => file(path),
    refreshDirectories,
    expand,
    expandAncestors: vi.fn(async () => {}),
    remapExpanded: vi.fn()
  } as unknown as ReturnType<typeof useExplorerTree>
  const reveal = vi.fn()
  const add = vi.fn()
  const commands = useExplorerCommands({
    host,
    tree,
    reveal,
    toast: { add },
    clipboardStore: createExplorerClipboardStore()
  })
  return {
    project,
    opened,
    controller,
    fs,
    applied,
    notify,
    openFile,
    tree,
    reveal,
    add,
    commands,
    refreshDirectories,
    host,
    withFileGuard
  }
}

it.each([
  [
    'RP/textures/blocks',
    'stone.v2.PNG',
    {
      mode: 'block',
      directory: 'RP/textures/blocks',
      resourceRoot: 'RP',
      name: 'stone.v2',
      extension: 'png'
    }
  ],
  [
    'RP/textures',
    'items/gem.tga',
    {
      mode: 'item',
      directory: 'RP/textures/items',
      resourceRoot: 'RP',
      name: 'gem',
      extension: 'tga'
    }
  ]
])('opens the texture dialog for a new image in %s named %s', async (parent, name, draft) => {
  const f = fixture()
  const createTexture = vi.fn()
  Object.assign(f.host, { packRoots: {}, createTexture })
  await f.commands.startCreate('file', parent)
  f.commands.setInputValue(() => name)
  await whenSettled()
  await f.commands.commitCreate()
  expect(createTexture).toHaveBeenCalledExactlyOnceWith(draft)
  expect(f.fs.createFile).not.toHaveBeenCalled()
  expect(f.fs.createDirectory).not.toHaveBeenCalled()
})

it.each([
  ['BP/structures/town', 'house.mcstructure', 'BP/structures/town'],
  ['BP', 'house.mcstructure', 'BP/structures'],
  ['', 'house.mcstructure', 'BP/structures'],
  ['BP', 'village/house.mcstructure', 'BP/structures/village'],
  ['', 'BP/village/house.mcstructure', 'BP/structures/village']
])(
  'opens the structure dialog for a new structure in "%s" named %s',
  async (parent, name, directory) => {
    const f = fixture()
    const createStructure = vi.fn()
    f.fs.exists.mockImplementation(async path => path === 'BP')
    Object.assign(f.host, { packRoots: {}, createStructure })
    await f.commands.startCreate('file', parent)
    f.commands.setInputValue(() => name)
    await whenSettled()
    await f.commands.commitCreate()
    expect(createStructure).toHaveBeenCalledExactlyOnceWith(directory, 'house')
    expect(f.fs.createFile).not.toHaveBeenCalled()
  }
)

it.each([
  ['has no behavior pack', [], 'this project has none'],
  ['already has that structure', ['BP', 'BP/structures/house.mcstructure'], 'already exists']
])('reports a moved structure when the project %s', async (_case, existing, message) => {
  const f = fixture()
  const createStructure = vi.fn()
  Object.assign(f.host, { packRoots: {}, createStructure })
  f.fs.exists.mockImplementation(async path => existing.includes(path))
  await f.commands.startCreate('file', 'RP')
  f.commands.setInputValue(() => 'house.mcstructure')
  await whenSettled()
  await f.commands.commitCreate()
  expect(createStructure).not.toHaveBeenCalled()
  expect(f.fs.createFile).not.toHaveBeenCalled()
  expect(f.add).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ description: expect.stringContaining(message) })
  )
})

it('still creates other files and image-named folders directly', async () => {
  const f = fixture()
  Object.assign(f.host, { packRoots: {} })
  for (const [kind, name] of [
    ['file', 'notes.txt'],
    ['directory', 'icons.png']
  ] as const) {
    await f.commands.startCreate(kind, 'RP')
    f.commands.setInputValue(() => name)
    await whenSettled()
    await f.commands.commitCreate()
  }
  expect(f.fs.createFile).toHaveBeenCalledExactlyOnceWith('RP/notes.txt', '')
  expect(f.fs.createDirectory).toHaveBeenCalledWith('RP/icons.png')
})

it('refuses stale Trash restores after project replacement', async () => {
  const f = fixture()
  f.commands.setTrashOpen(true)
  await f.commands.refreshTrash()
  f.project.select(() => ({ ...f.opened }))
  await f.commands.restoreTrash('old-item')
  expect(trashMocks.restore).not.toHaveBeenCalled()
  expect(f.notify).not.toHaveBeenCalled()
})

it.each(['none', 'one', 'all', 'all except texture', 'clear all'] as const)(
  'only trashes authored connected files selected for deletion (%s)',
  async selection => {
    const seedMembers = vi.fn(async () => [
      'BP/seed.json',
      'RP/texture.png',
      'RP/texture.png',
      'RP/model.geo.json',
      'BP/selected/covered.json',
      'RP/generated.png'
    ])
    const f = fixture(seedMembers)
    f.host.listProjectFiles = () => [
      'BP/seed.json',
      'BP/selected/covered.json',
      'RP/texture.png',
      'RP/model.geo.json'
    ]
    await f.commands.requestDelete([
      file('BP/seed.json'),
      { path: 'BP/selected', name: 'selected', kind: 'directory' }
    ])
    expect(seedMembers).toHaveBeenCalledWith(['BP/seed.json'])
    await whenSettled()
    expect(f.commands.deleteDialog().connected.map(file => file.path)).toEqual([
      'RP/texture.png',
      'RP/model.geo.json'
    ])
    expect(f.commands.deleteDialog().selectedConnectedPaths.size).toBe(0)
    f.commands.setDeleteConnected(true, 'RP/generated.png')
    if (selection === 'one') f.commands.setDeleteConnected(true, 'RP/texture.png')
    if (selection.startsWith('all') || selection === 'clear all')
      f.commands.setDeleteConnected(true)
    if (selection === 'all except texture') f.commands.setDeleteConnected(false, 'RP/texture.png')
    if (selection === 'clear all') f.commands.setDeleteConnected(false)
    await whenSettled()
    const includeTexture = selection === 'one' || selection === 'all'
    const paths = [
      'BP/seed.json',
      'BP/selected',
      ...(includeTexture ? ['RP/texture.png'] : []),
      ...(selection.startsWith('all') ? ['RP/model.geo.json'] : [])
    ]
    expect([...f.commands.deleteDialog().selectedConnectedPaths]).toEqual(paths.slice(2))
    await f.commands.confirmDelete()
    expect(f.applied.mock.calls.map(([target]) => target.path)).toEqual(paths)
    expect(f.withFileGuard.mock.calls.map(([guarded]) => guarded)).toEqual([paths])
  }
)

it('offers connected files when both a seed and its parent folder are selected', async () => {
  const seedPath = 'BP/entities/cow.json'
  const connectedPath = 'RP/entity/cow.json'
  const seedMembers = vi.fn(async () => [seedPath, connectedPath])
  const f = fixture(seedMembers)
  f.host.listProjectFiles = () => [seedPath, connectedPath]
  const folder = { path: 'BP/entities', name: 'entities', kind: 'directory' as const }

  await f.commands.requestDelete([folder, file(seedPath)])
  await whenSettled()

  expect(seedMembers).toHaveBeenCalledWith([seedPath])
  expect(f.commands.deleteDialog()).toMatchObject({
    targets: [folder],
    connected: [file(connectedPath)]
  })
  f.commands.setDeleteConnected(true, connectedPath)
  await f.commands.confirmDelete()
  expect(f.applied.mock.calls.map(([target]) => target.path)).toEqual([folder.path, connectedPath])
})

it('ignores a connected-file lookup after the delete selection is replaced', async () => {
  const lookup = Promise.withResolvers<string[]>()
  const seedMembers = vi.fn(async (): Promise<string[]> => []).mockReturnValueOnce(lookup.promise)
  const f = fixture(seedMembers)
  f.host.listProjectFiles = vi.fn(() => ['RP/texture.png'])

  const old = f.commands.requestDelete([file('BP/seed.json')])
  f.commands.closeDelete()
  await f.commands.requestDelete([file('BP/other.json')])
  lookup.resolve(['RP/texture.png'])
  await old
  await whenSettled()

  expect(f.host.listProjectFiles).not.toHaveBeenCalled()
  expect(f.commands.deleteDialog()).toMatchObject({
    targets: [file('BP/other.json')],
    connected: [],
    loading: false
  })
})

it('revokes the captured dirty-delete callback immediately on Close, before signals settle', async () => {
  const f = fixture()
  const decision = Promise.withResolvers<void>()
  let guarded!: () => void | Promise<void>
  f.withFileGuard.mockImplementationOnce(async (_paths, action) => {
    guarded = () => action(new DiscardedEdits([]))
    await decision.promise
    await action(new DiscardedEdits([]))
    return true
  })
  f.commands.requestDelete([file('a.json')])
  const pending = f.commands.confirmDelete()
  f.commands.closeDelete()
  f.commands.requestDelete([file('b.json')])
  decision.resolve()
  await pending
  await guarded()
  expect(f.applied).not.toHaveBeenCalled()
  await f.commands.confirmDelete()
  expect(f.applied).toHaveBeenCalledWith({
    kind: 'delete',
    path: 'b.json',
    discarded: undefined,
    isCurrent: expect.any(Function)
  })
})

it('stops remaining targets when Close revokes an already admitted bulk deletion', async () => {
  const f = fixture(),
    first = Promise.withResolvers<undefined>()
  f.applied.mockReturnValueOnce(first.promise)
  f.commands.requestDelete([file('a.json'), file('b.json')])
  const pending = f.commands.confirmDelete()
  expect(f.applied.mock.calls[0]![0].isCurrent?.()).toBe(true)
  f.commands.closeDelete()
  expect(f.applied.mock.calls[0]![0].isCurrent?.()).toBe(false)
  first.resolve(undefined)
  await pending
  expect(f.applied).toHaveBeenCalledTimes(1)
  expect(f.refreshDirectories).toHaveBeenCalledWith([''])
  expect(f.add).not.toHaveBeenCalled()
})

it('does not recapture a closed Trash or admit retained restore/purge commands', async () => {
  const f = fixture()
  await f.commands.refreshTrash()
  expect(trashMocks.list).not.toHaveBeenCalled()
  f.commands.setTrashOpen(true)
  await f.commands.refreshTrash()
  f.commands.setTrashOpen(false)
  await f.commands.restoreTrash('old-item')
  await f.commands.purgeTrash('old-item')
  expect(trashMocks.restore).not.toHaveBeenCalled()
  expect(trashMocks.purge).not.toHaveBeenCalled()
})

it('revokes old listing admission immediately while a fresh project listing is pending', async () => {
  const f = fixture(),
    listing = Promise.withResolvers<{ entries: []; problems: [] }>()
  f.commands.setTrashOpen(true)
  await f.commands.refreshTrash()
  f.project.select(() => ({ ...f.opened }))
  trashMocks.list.mockReturnValueOnce(listing.promise)
  const refreshing = f.commands.refreshTrash()
  await f.commands.restoreTrash('old-item')
  expect(trashMocks.restore).not.toHaveBeenCalled()
  listing.resolve({ entries: [], problems: [] })
  await refreshing
})

it('admits only one Trash writer before reactive pending state settles', async () => {
  const f = fixture(),
    disk = Promise.withResolvers<string>()
  f.commands.setTrashOpen(true)
  await f.commands.refreshTrash()
  trashMocks.restore.mockReturnValueOnce(disk.promise)
  const pending = f.commands.restoreTrash('old-item')
  await f.commands.restoreTrash('old-item')
  await f.commands.purgeTrash('old-item')
  await vi.waitFor(() => expect(trashMocks.restore).toHaveBeenCalledOnce())
  expect(trashMocks.purge).not.toHaveBeenCalled()
  disk.resolve('a.json')
  await pending
})

it('drops a late Trash listing after Close and rejects its retained commands', async () => {
  const f = fixture(),
    listing = Promise.withResolvers<{ entries: []; problems: [] }>()
  trashMocks.list.mockReturnValueOnce(listing.promise)
  f.commands.setTrashOpen(true)
  f.commands.setTrashOpen(false)
  listing.resolve({ entries: [], problems: [] })
  await whenSettled()
  await f.commands.restoreTrash('old-item')
  expect(trashMocks.restore).not.toHaveBeenCalled()
})

it.each(['restore', 'purge'] as const)(
  'revokes queued %s on Close and keeps its ticket retired after reopening',
  async action => {
    const f = fixture(),
      disk = Promise.withResolvers<string>()
    f.commands.setTrashOpen(true)
    await f.commands.refreshTrash()
    const mock = action === 'restore' ? trashMocks.restore : trashMocks.purge
    mock.mockReturnValueOnce(disk.promise)
    const pending =
      action === 'restore' ? f.commands.restoreTrash('old-item') : f.commands.purgeTrash('old-item')
    await vi.waitFor(() => expect(mock).toHaveBeenCalledOnce())
    const options = mock.mock.calls[0]![2] as { isCurrent: () => boolean }
    expect(options.isCurrent()).toBe(true)
    f.commands.setTrashOpen(false)
    expect(options.isCurrent()).toBe(false)
    f.commands.setTrashOpen(true)
    expect(options.isCurrent()).toBe(false)
    disk.resolve('a.json')
    await pending
    expect(f.notify).not.toHaveBeenCalled()
    expect(f.reveal).not.toHaveBeenCalled()
  }
)

it('revokes Trash commands and guarded deletes when their canonical owner is disposed', async () => {
  const owned = createRoot(dispose => ({ ...fixture(), dispose }))
  owned.commands.setTrashOpen(true)
  await owned.commands.refreshTrash()
  owned.commands.requestDelete([file('a.json')])
  owned.dispose()
  await owned.commands.restoreTrash('old-item')
  await owned.commands.purgeTrash('old-item')
  await owned.commands.confirmDelete()
  expect(trashMocks.restore).not.toHaveBeenCalled()
  expect(trashMocks.purge).not.toHaveBeenCalled()
  expect(owned.applied).not.toHaveBeenCalled()
})

it('publishes successful restores before runtime releases the recovery copy', async () => {
  const f = fixture()
  f.commands.setTrashOpen(true)
  await f.commands.refreshTrash()
  trashMocks.restore.mockImplementationOnce(async (_fs, _id, options) => {
    expect(f.notify).not.toHaveBeenCalled()
    await options.publish('nested/a.json')
    expect(f.notify).toHaveBeenCalledWith([{ kind: 'rescan', path: 'nested/a.json' }])
    expect(f.refreshDirectories).toHaveBeenCalledWith(['nested'])
    return 'nested/a.json'
  })
  await f.commands.restoreTrash('old-item', 'nested/a.json')
  expect(f.reveal).toHaveBeenCalledWith('nested/a.json', true)
})

it('refuses publication when a destination editor opens during physical restoration', async () => {
  const f = fixture()
  f.commands.setTrashOpen(true)
  await f.commands.refreshTrash()
  trashMocks.restore.mockImplementationOnce(async (_fs, _id, options) => {
    Object.defineProperty(f.host, 'openEditors', {
      value: [{ path: 'nested/a.json', dirty: true }]
    })
    await options.publish('nested/a.json')
    return 'nested/a.json'
  })
  await f.commands.restoreTrash('old-item', 'nested')
  expect(f.notify).not.toHaveBeenCalled()
  expect(f.reveal).not.toHaveBeenCalled()
  await whenSettled()
  expect(f.commands.trashError()).toContain('drafts will be preserved')
})

it('preserves open destination drafts before admitting a restore', async () => {
  const f = fixture()
  Object.defineProperty(f.host, 'openEditors', { value: [{ path: 'nested/a.json', dirty: true }] })
  f.commands.setTrashOpen(true)
  await f.commands.refreshTrash()
  await f.commands.restoreTrash('old-item', 'nested')
  expect(trashMocks.restore).not.toHaveBeenCalled()
  await whenSettled()
  expect(f.commands.trashError()).toContain('drafts will be preserved')
})

it('respects the existing dirty guard before retaining selected saved files', async () => {
  const f = fixture()
  f.withFileGuard.mockResolvedValueOnce(false)
  f.commands.requestDelete([file('a.json')])
  await f.commands.confirmDelete()
  expect(f.withFileGuard).toHaveBeenCalledOnce()
  expect(f.withFileGuard.mock.calls[0]![0]).toEqual(['a.json'])
  expect(f.applied).not.toHaveBeenCalled()
})

it('stops a multi-delete when the first admitted deletion completes after project replacement', async () => {
  const f = fixture()
  const first = Promise.withResolvers<undefined>()
  f.applied.mockImplementationOnce(() => first.promise)
  f.commands.requestDelete([file('a.json'), file('b.json')])
  const pending = f.commands.confirmDelete()
  expect(f.applied).toHaveBeenCalledOnce()
  f.project.select(() => ({ ...f.opened }))
  first.resolve(undefined)
  await pending
  expect(f.applied.mock.calls).toEqual([
    [{ kind: 'delete', path: 'a.json', discarded: undefined, isCurrent: expect.any(Function) }]
  ])
  expect(f.refreshDirectories).not.toHaveBeenCalled()
  expect(f.add).not.toHaveBeenCalled()
})

it('retains the project owner that displayed a delete confirmation', async () => {
  const f = fixture()
  f.commands.requestDelete([file('a.json')])
  f.project.select(() => ({ ...f.opened }))
  await f.commands.confirmDelete()
  expect(f.applied).not.toHaveBeenCalled()
  f.commands.requestDelete([file('new.json')])
  await f.commands.confirmDelete()
  expect(f.applied).toHaveBeenCalledWith({
    kind: 'delete',
    path: 'new.json',
    discarded: undefined,
    isCurrent: expect.any(Function)
  })
})

it('does not dispatch a cut rename after old-project destination lookup finishes', async () => {
  const f = fixture()
  const lookup = Promise.withResolvers<boolean>()
  f.fs.exists.mockImplementationOnce(() => lookup.promise)
  f.commands.setClipboard([file('from/a.json')], 'cut')
  const pending = f.commands.paste({ path: 'target', name: 'target', kind: 'directory' })
  f.project.select(() => ({ ...f.opened }))
  lookup.resolve(false)
  await pending
  expect(f.applied).not.toHaveBeenCalled()
  expect(f.fs.copy).not.toHaveBeenCalled()
  expect(f.notify).not.toHaveBeenCalled()
  expect(f.add).not.toHaveBeenCalled()
})

it.each(['project', 'controller'] as const)(
  'does not publish a completed duplicate after %s replacement',
  async replacement => {
    const f = fixture()
    const copy = Promise.withResolvers<undefined>()
    f.fs.copy.mockImplementationOnce(() => copy.promise)
    const pending = f.commands.duplicate(file('a.json'))
    await vi.waitFor(() => expect(f.fs.copy).toHaveBeenCalledOnce())
    if (replacement === 'project') f.project.select(() => ({ ...f.opened }))
    else f.controller.end()
    copy.resolve(undefined)
    await pending
    expect(f.notify).not.toHaveBeenCalled()
    expect(f.refreshDirectories).not.toHaveBeenCalled()
    expect(f.reveal).not.toHaveBeenCalled()
    expect(f.tree.renamingPath()).toBeNull()
    expect(f.add).not.toHaveBeenCalled()
  }
)

it('continues confirmed multi-delete after an ordinary per-file failure in the current project', async () => {
  const f = fixture()
  f.applied.mockRejectedValueOnce(new Error('Permission denied'))
  f.commands.requestDelete([file('a.json'), file('b.json')])
  await f.commands.confirmDelete()
  expect(f.applied).toHaveBeenCalledTimes(2)
  expect(f.applied).toHaveBeenLastCalledWith({
    kind: 'delete',
    path: 'b.json',
    discarded: undefined,
    isCurrent: expect.any(Function)
  })
  expect(f.add).toHaveBeenCalledTimes(2)
  expect(f.add).toHaveBeenCalledWith(
    expect.objectContaining({
      title: 'Could not move a.json to project Trash',
      description: 'Permission denied'
    })
  )
  expect(f.add).toHaveBeenCalledWith(
    expect.objectContaining({ title: 'Moved 1 of 2 items to project Trash', color: 'warning' })
  )
  await whenSettled()
  expect(f.commands.deleteDialog().open).toBe(false)
})

it('awaits an admitted deletion and reports its actual failure after retirement without deleting the next target', async () => {
  const f = fixture()
  const disk = Promise.withResolvers<undefined>()
  const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    f.applied.mockReturnValueOnce(disk.promise)
    f.commands.requestDelete([file('a.json'), file('b.json')])
    let finished = false
    const pending = f.commands.confirmDelete().then(() => {
      finished = true
    })
    expect(f.applied).toHaveBeenCalledOnce()
    f.controller.end()
    f.project.select(() => ({ ...f.opened }))
    await whenSettled()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(finished).toBe(false)
    const failure = new Error('Disk denied the deletion')
    disk.reject(failure)
    await pending
    expect(diagnostic).toHaveBeenCalledWith(
      '[salp] Could not delete a.json in retired project',
      failure
    )
    expect(f.applied).toHaveBeenCalledOnce()
    expect(f.add).not.toHaveBeenCalled()
    expect(f.refreshDirectories).not.toHaveBeenCalled()
  } finally {
    disk.resolve(undefined)
    diagnostic.mockRestore()
  }
})

it('renames to the name typed when it repeats the extension the field kept', async () => {
  const f = fixture()
  f.commands.startRename(file('RP/textures/old.png'))
  f.commands.setInputValue('new.png.png')
  await whenSettled()
  await f.commands.commitRename()
  expect(f.applied).toHaveBeenCalledWith({
    kind: 'rename',
    path: 'RP/textures/old.png',
    to: 'RP/textures/new.png'
  })
})

it('does not rename onto a file in another folder, but changes the case of a name', async () => {
  const f = fixture()
  f.fs.exists.mockResolvedValue(true)
  const rename = async (name: string) => {
    f.commands.startRename(file('a.json'))
    f.commands.setInputValue(name)
    await whenSettled()
    await f.commands.commitRename()
  }
  await rename('archive/a.json')
  expect(f.applied).not.toHaveBeenCalled()
  expect(f.add).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      title: 'Rename failed',
      description: '“archive/a.json” already exists.'
    })
  )
  await rename('A.json')
  expect(f.applied).toHaveBeenCalledExactlyOnceWith({
    kind: 'rename',
    path: 'a.json',
    to: 'A.json'
  })
})

it.each(['rename', 'move', 'paste'] as const)(
  'awaits an admitted %s without remapping replacement-project folders',
  async action => {
    const f = fixture()
    const folder: FileTreeEntry = { path: 'old', name: 'old', kind: 'directory' }
    f.tree.findEntry = () => folder
    const disk = Promise.withResolvers<undefined>()
    f.applied.mockReturnValueOnce(disk.promise)
    if (action === 'rename') {
      f.commands.startRename(folder)
      f.commands.setInputValue('new')
      await whenSettled()
    } else if (action === 'paste') {
      f.commands.setClipboard([folder], 'cut')
      await whenSettled()
    }
    let finished = false
    const pending = (
      action === 'rename'
        ? f.commands.commitRename()
        : action === 'move'
          ? f.commands.move(['old'], 'target')
          : f.commands.paste({ path: 'target', name: 'target', kind: 'directory' })
    ).then(() => {
      finished = true
    })
    await vi.waitFor(() => expect(f.applied).toHaveBeenCalledOnce())
    f.controller.end()
    f.project.select(() => ({ ...f.opened }))
    await whenSettled()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(finished).toBe(false)
    disk.resolve(undefined)
    await pending
    expect(f.tree.remapExpanded).not.toHaveBeenCalled()
    expect(f.refreshDirectories).not.toHaveBeenCalled()
    expect(f.reveal).not.toHaveBeenCalled()
    expect(f.add).not.toHaveBeenCalled()
  }
)

it('reports completed import batches and retains partial-write failures for inspection', async () => {
  const f = fixture(),
    second = Promise.withResolvers<void>()
  const writeFiles = vi
    .fn()
    .mockResolvedValueOnce(undefined)
    .mockImplementationOnce(() => second.promise)
  Object.assign(f.fs, { writeFiles })
  const importing = f.commands.importFiles(
    Array.from({ length: 64 }, (_, i) => new File(['x'], `${i}.txt`)),
    ''
  )
  await vi.waitFor(() => {
    flush()
    expect(taskProgress.tasks().find(task => task.label === 'Import files')).toMatchObject({
      completed: 32,
      total: 64
    })
  })
  second.reject(new Error('Disk full'))
  await importing
  flush()
  const failed = taskProgress.tasks().find(task => task.label === 'Import files')!
  expect(failed).toMatchObject({ error: 'Disk full', completed: 32, total: 64 })
  taskProgress.dismiss(failed.id)
  expect(writeFiles).toHaveBeenCalledTimes(2)
  expect(f.notify).toHaveBeenCalledWith(
    expect.arrayContaining([{ kind: 'add', path: '0.txt', content: 'x' }])
  )
  expect(f.notify).toHaveBeenLastCalledWith([{ kind: 'rescan', path: '' }])
})

it('imports folder selections in binary batches, preserves paths and reserves collisions from one listing', async () => {
  const f = fixture(),
    writeFiles = vi.fn(async (_files: readonly { path: string; bytes: Uint8Array }[]) => {})
  Object.assign(f.fs, { writeFiles })
  f.fs.list.mockResolvedValue([{ name: 'Pack', path: 'Pack', kind: 'directory' }])
  const files = ['Pack/entities/a.json', 'Pack/textures/a.png', 'A.txt', 'a.txt'].map(path => {
    const file = new File(['data'], path.split('/').at(-1)!)
    if (path.includes('/')) Object.defineProperty(file, 'webkitRelativePath', { value: path })
    return file
  })
  await f.commands.importFiles(files, '')
  expect(f.fs.list).toHaveBeenCalledOnce()
  expect(f.fs.exists).not.toHaveBeenCalled()
  expect(f.fs.writeBytes).not.toHaveBeenCalled()
  expect(writeFiles).toHaveBeenCalledOnce()
  expect(writeFiles.mock.calls[0]?.[0].map((file: { path: string }) => file.path)).toEqual([
    'Pack copy/entities/a.json',
    'Pack copy/textures/a.png',
    'A.txt',
    'a copy.txt'
  ])
})

it.each(['copy', 'cut', 'duplicate', 'move', 'delete', 'restore', 'purge', 'empty'] as const)(
  'owns footer progress until %s finishes',
  async action => {
    const f = fixture(),
      gate = Promise.withResolvers<void>()
    let pending: Promise<unknown>
    let label: string
    if (action === 'copy' || action === 'cut') {
      f.commands.setClipboard([file('a.json')], action)
      await whenSettled()
      if (action === 'copy') f.fs.copy.mockImplementationOnce(() => gate.promise)
      else f.applied.mockImplementationOnce(() => gate.promise)
      pending = f.commands.paste({ path: 'target', name: 'target', kind: 'directory' })
      label = action === 'copy' ? 'Copy items' : 'Move items'
    } else if (action === 'duplicate') {
      f.fs.copy.mockImplementationOnce(() => gate.promise)
      pending = f.commands.duplicate(file('a.json'))
      label = 'Duplicate item'
    } else if (action === 'move') {
      f.applied.mockImplementationOnce(() => gate.promise)
      pending = f.commands.move(['a.json'], 'target')
      label = 'Move items'
    } else if (action === 'delete') {
      f.applied.mockImplementationOnce(() => gate.promise)
      f.commands.requestDelete([file('a.json')])
      pending = f.commands.confirmDelete()
      label = 'Move to Trash'
    } else {
      f.commands.setTrashOpen(true)
      await f.commands.refreshTrash()
      if (action === 'restore') {
        trashMocks.restore.mockImplementationOnce(async () => {
          await gate.promise
          return 'a.json'
        })
        pending = f.commands.restoreTrash('old-item')
        label = 'Restore from Trash'
      } else {
        trashMocks.purge.mockImplementationOnce(() => gate.promise)
        pending = action === 'purge' ? f.commands.purgeTrash('old-item') : f.commands.emptyTrash()
        label = action === 'purge' ? 'Delete Trash item' : 'Empty Trash'
      }
    }
    await whenSettled()
    expect(taskProgress.tasks().find(task => task.label === label && !task.error)).toBeTruthy()
    gate.resolve()
    await pending
    await whenSettled()
    expect(taskProgress.tasks().some(task => task.label === label && !task.error)).toBe(false)
  }
)

it.each(['move', 'copy'] as const)(
  'transfers a selected directory as one %s operation and drops selected descendants',
  async action => {
    const f = fixture()
    const folder = { path: 'BP', name: 'BP', kind: 'directory' as const }
    vi.spyOn(f.tree, 'findEntry').mockReturnValue(folder)
    f.fs.list.mockResolvedValue([folder])
    if (action === 'move') {
      await f.commands.move(['BP', 'BP/entities/a.json', 'BP/textures/a.png'], 'target')
      expect(f.applied).toHaveBeenCalledExactlyOnceWith({
        kind: 'rename',
        path: 'BP',
        to: 'target/BP'
      })
    } else {
      f.commands.setClipboard(
        [folder, file('BP/entities/a.json'), file('BP/textures/a.png')],
        'copy'
      )
      await whenSettled()
      await f.commands.paste({ path: 'target', name: 'target', kind: 'directory' })
      expect(f.fs.copy).toHaveBeenCalledExactlyOnceWith('BP', 'target/BP')
      expect(f.notify).toHaveBeenCalledExactlyOnceWith([{ kind: 'rescan', path: 'target/BP' }])
    }
    // A copy only finds out whether it is a folder, and doesn't read the folders in it.
    expect(f.fs.list.mock.calls).toEqual(action === 'copy' ? [['']] : [])
    expect(f.fs.writeBytes).not.toHaveBeenCalled()
  }
)

it('offers Duplicate for the kind of feature a file defines', () => {
  const f = fixture()
  const show = vi.fn(async (_path: string) => {})
  Object.assign(f.host, {
    openers: editorCatalog().openers,
    packRoots: { behaviorPack: 'BP' },
    worldRoots: [],
    duplicateFeature: {
      labelOf: (path: string) =>
        path.startsWith('BP/entities/') ? 'Entity' : path.startsWith('BP/blocks/') ? 'Block' : null,
      show
    }
  })
  const labels = (path: string) =>
    f.commands
      .contextMenu(file(path), [file(path)])
      .flat()
      .map(item => item.label)
  expect(labels('BP/items/sword.json').filter(label => label?.startsWith('Duplicate '))).toEqual([])
  expect(labels('BP/blocks/ore.json')).toContain('Duplicate Block…')
  const item = f.commands
    .contextMenu(file('BP/entities/pig.json'), [file('BP/entities/pig.json')])
    .flat()
    .find(entry => entry.label === 'Duplicate Entity…')
  item?.onSelect?.()
  expect(show).toHaveBeenCalledWith('BP/entities/pig.json')
})

it('builds one fixed menu per target kind and only offers creators that apply', () => {
  const f = fixture()
  Object.assign(f.host, {
    openers: editorCatalog().openers,
    packRoots: { behaviorPack: 'BP' },
    worldRoots: ['worlds/a']
  })
  const folder = (path: string): FileTreeEntry => ({
    path,
    name: path.split('/').pop()!,
    kind: 'directory'
  })
  const labels = (target: FileTreeEntry | null, selection: readonly FileTreeEntry[] = []) =>
    f.commands.contextMenu(target, selection).map(section => section.map(item => item.label))

  const fileMenu = labels(file('BP/items/sword.json'))
  expect(fileMenu.flat()).not.toContain('New File…')
  expect(fileMenu.slice(1)).toEqual([
    ['Cut', 'Copy', 'Paste', 'Duplicate'],
    ['Copy Path', 'Copy Relative Path'],
    ['Rename…', 'Delete']
  ])

  expect(labels(folder('BP/items'))).toEqual([
    ['New File…', 'New Folder…', 'New Texture…'],
    ['Find in Folder…'],
    ['Cut', 'Copy', 'Paste', 'Duplicate'],
    ['Copy Path', 'Copy Relative Path'],
    ['Rename…', 'Delete']
  ])
  expect(labels(folder('BP/structures'))[0]).toContain('New Structure…')
  for (const path of ['BP', 'BP/worldgen', 'BP/worldgen/structures/ruins'])
    expect(labels(folder(path))[0]).toContain('New Jigsaw Structure…')
  expect(labels(folder('BP/worldgen/template_pools'))[0]).not.toContain('New Jigsaw Structure…')
  expect(labels(folder('worlds/a'))[0]).toContain('New World…')

  const selection = [file('a.json'), file('b.json')]
  expect(labels(selection[0]!, selection)).toEqual([
    ['Cut', 'Copy', 'Paste'],
    ['Copy Paths', 'Copy Relative Paths'],
    ['Delete 2 Items']
  ])

  expect(labels(null)).toEqual([
    ['New File…', 'New Folder…', 'New Texture…'],
    ['Paste'],
    ['Refresh', 'Collapse All']
  ])
})

it.each([
  ['c', 'metaKey'],
  ['x', 'metaKey'],
  ['c', 'ctrlKey'],
  ['x', 'ctrlKey']
] as const)(
  'pastes the selected rows into the focused folder after %s with %s',
  async (key, mod) => {
    const f = fixture()
    const press = (key: string, focused: ReturnType<typeof file>, selected = [focused]) => {
      const preventDefault = vi.fn()
      f.commands.onKeydown({ key, [mod]: true, preventDefault } as never, focused, selected)
      expect(preventDefault).toHaveBeenCalledOnce()
    }
    const target = { path: 'target', name: 'target', kind: 'directory' as const }
    press(key, file('from/a.json'), [file('from/a.json'), file('from/b.json')])
    await whenSettled()
    press('v', target)
    await vi.waitFor(() => expect(f.reveal).toHaveBeenCalledWith('target/b.json', true))
    if (key === 'c') {
      expect(f.fs.copy.mock.calls).toEqual([
        ['from/a.json', 'target/a.json'],
        ['from/b.json', 'target/b.json']
      ])
      expect(f.applied).not.toHaveBeenCalled()
    } else {
      expect(f.applied.mock.calls.map(([change]) => [change.path, change.to])).toEqual([
        ['from/a.json', 'target/a.json'],
        ['from/b.json', 'target/b.json']
      ])
      expect(f.fs.copy).not.toHaveBeenCalled()
    }
  }
)

it.each([true, false])(
  'handles composed characters for Mac Option shortcuts (altKey %s)',
  async altKey => {
    const option = { altKey, getModifierState: (modifier: string) => !altKey && modifier === 'Alt' }
    const f = fixture()
    const findInFolder = vi.fn()
    const writeText = vi.fn(async () => {})
    Object.assign(f.host, { findInFolder, projectPath: '/project' })
    vi.stubGlobal('navigator', { platform: 'MacIntel', clipboard: { writeText } })
    try {
      const focused = file('BP/a.json')
      f.commands.onKeydown(
        { key: 'ç', code: 'KeyC', ...option, metaKey: true, preventDefault: vi.fn() } as never,
        focused,
        []
      )
      expect(writeText).toHaveBeenCalledWith('/project/BP/a.json')
      f.commands.onKeydown(
        { key: 'Ï', code: 'KeyF', ...option, shiftKey: true, preventDefault: vi.fn() } as never,
        focused,
        []
      )
      expect(findInFolder).toHaveBeenCalledWith('BP')
    } finally {
      vi.unstubAllGlobals()
    }
  }
)

it.each([
  ['F', 'KeyY', 1],
  ['U', 'KeyF', 0]
] as const)('uses the Dvorak letter %s for Find in Folder on Linux', (key, code, calls) => {
  const f = fixture()
  const findInFolder = vi.fn()
  Object.assign(f.host, { findInFolder })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  try {
    f.commands.onKeydown(
      { key, code, altKey: true, shiftKey: true, preventDefault: vi.fn() } as never,
      file('BP/a.json'),
      []
    )
    expect(findInFolder).toHaveBeenCalledTimes(calls)
  } finally {
    vi.unstubAllGlobals()
  }
})

it.each([
  [false, '/project/BP/a.json', 'Path copied'],
  [true, 'BP/a.json', 'Relative path copied']
])('says which path the keyboard copied (Shift %s)', async (shiftKey, description, title) => {
  const f = fixture()
  Object.assign(f.host, { projectPath: '/project' })
  vi.stubGlobal('navigator', {
    platform: 'Linux',
    clipboard: { writeText: vi.fn(async () => {}) }
  })
  try {
    f.commands.onKeydown(
      { key: 'c', ctrlKey: true, altKey: true, shiftKey, preventDefault: vi.fn() } as never,
      file('BP/a.json'),
      []
    )
    await vi.waitFor(() =>
      expect(f.add).toHaveBeenCalledWith(expect.objectContaining({ title, description }))
    )
  } finally {
    vi.unstubAllGlobals()
  }
})

it('keeps Cyrillic typeahead on Mac when Option is not held', () => {
  const f = fixture()
  const findInFolder = vi.fn()
  const preventDefault = vi.fn()
  Object.assign(f.host, { findInFolder })
  vi.stubGlobal('navigator', { platform: 'MacIntel' })
  try {
    f.commands.onKeydown(
      {
        key: 'А',
        code: 'KeyF',
        altKey: false,
        shiftKey: true,
        getModifierState: () => false,
        preventDefault
      } as never,
      file('BP/a.json'),
      []
    )
    expect(findInFolder).not.toHaveBeenCalled()
    expect(preventDefault).not.toHaveBeenCalled()
  } finally {
    vi.unstubAllGlobals()
  }
})

it('stops emptying Trash when the dialog closes during a purge', async () => {
  const f = fixture()
  const disk = Promise.withResolvers<void>()
  trashMocks.list.mockResolvedValue({
    entries: ['one', 'two'].map(id => ({ id, path: id + '.json' })),
    problems: []
  })
  f.commands.setTrashOpen(true)
  await f.commands.refreshTrash()
  trashMocks.purge.mockReturnValueOnce(disk.promise)
  const pending = f.commands.emptyTrash()
  await vi.waitFor(() => expect(trashMocks.purge).toHaveBeenCalledOnce())
  f.commands.setTrashOpen(false)
  disk.resolve()
  await pending
  expect(trashMocks.purge).toHaveBeenCalledOnce()
  expect(trashMocks.purge.mock.calls[0]![1]).toBe('one')
})

it('includes the unsaved layers of a texture in the delete decision', async () => {
  const f = fixture()
  Object.assign(f.host, { unsavedPaths: { 'art/layers/a.png.layers': true } })
  await f.commands.requestDelete([file('a.png')])
  await f.commands.confirmDelete()
  expect(f.withFileGuard.mock.calls[0]![0]).toEqual(['a.png', 'art/layers/a.png.layers'])
})
