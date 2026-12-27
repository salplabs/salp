import { createTestProjectWorkspace } from '../../test/projectWorkspace'
import { whenSettled } from '~/runtime/settled'
import { createLifetime } from '~/runtime/owner'
import { createSignal } from '@solidjs/signals'

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ProjectFileSystem } from '@salpland/ide-runtime/protocol'
import type {
  SidebarHost,
  SidebarOpenEditor,
  SidebarProjectOperation
} from '../../app/shared/sidebarHost'
import { createExplorerClipboardStore } from '../../app/utils/explorerClipboard'
import type { SavedTabGroups } from '../../app/workbench/editor/useSavedTabGroups'
import type { SavedTabGroup } from '../../app/workbench/editor/savedTabGroups'
import type { ExplorerMenuGroups } from '../explorer/contracts'
import { useWorkbenchExplorer } from './explorerBridge'

// The app installs contributions and a worker during bootstrap; this controller test needs neither.
vi.mock('../../app/workbench/editor/ideComposition', async importOriginal => ({
  ...(await importOriginal<typeof import('../../app/workbench/editor/ideComposition')>()),
  listIdeFileOpeners: () => []
}))
vi.mock('../../app/utils/bedrockFileTypes', () => ({ bedrockFileType: () => null }))

const scopes: ReturnType<typeof createLifetime>[] = []
afterEach(() => {
  scopes.splice(0).forEach(scope => scope.dispose())
  localStorage.clear()
})
function menuId(groups: ExplorerMenuGroups, label: string): string {
  for (const group of groups)
    for (const item of group) {
      if (item.label === label) return item.id
      if (item.children) {
        const child = menuId(item.children, label)
        if (child) return child
      }
    }
  return ''
}
const file = (path: string) => ({ path, name: path.split('/').pop()!, kind: 'file' as const })
const folder = (path: string) => ({
  path,
  name: path.split('/').pop()!,
  kind: 'directory' as const
})
function savedGroup(id: string, name = id): SavedTabGroup {
  return {
    id,
    name,
    label: name,
    featureKey: null,
    expanded: false,
    members: [{ memberPath: 'BP/one.json', descriptor: { kind: 'text', path: 'BP/one.json' } }],
    activeMember: 0,
    recentMembers: [],
    createdAt: 0,
    updatedAt: 0
  } as SavedTabGroup
}
function fixture() {
  const list = vi.fn(async (path: string) =>
    path === ''
      ? [folder('BP'), file('loose.json')]
      : [file(`${path}/one.json`), file(`${path}/two.json`)]
  )
  const fs = {
    list,
    exists: vi.fn(async () => false),
    createFile: vi.fn(async () => {}),
    createDirectory: vi.fn(async () => {}),
    copy: vi.fn(async () => {}),
    writeBytes: vi.fn(async () => {})
  }
  const project = createTestProjectWorkspace({
    fs: fs as unknown as ProjectFileSystem,
    id: 'same-id'
  })
  let acceptedActivation = 0
  const activation = createSignal(0)
  const replaceActivation = () => activation[1](++acceptedActivation)
  const activePath = createSignal<string | null>(null)
  const reveal = createSignal<SidebarHost['revealRequest']>(null)
  const focus = createSignal<SidebarHost['focusRequest']>(null)
  const create = createSignal<SidebarHost['createRequest']>(null)
  const refresh = createSignal(0)
  const color = createSignal('#aa0000')
  const touched = createSignal(['BP/one.json'])
  const editors = createSignal<SidebarOpenEditor[]>([
    {
      groupId: 'left',
      groupIndex: 0,
      tabId: 'one',
      title: 'one.json',
      path: 'BP/one.json',
      kind: 'text',
      preview: false,
      dirty: true,
      active: true
    },
    {
      groupId: 'left',
      groupIndex: 0,
      tabId: 'two',
      title: 'two.json',
      path: 'BP/two.json',
      kind: 'text',
      preview: true,
      dirty: false,
      active: false
    },
    {
      groupId: 'right',
      groupIndex: 1,
      tabId: 'one',
      title: 'one.json',
      path: 'BP/one.json',
      kind: 'text',
      preview: false,
      dirty: true,
      active: false
    }
  ])
  let acceptedSavedList = [savedGroup('animals', 'Animals')]
  const savedList = createSignal(acceptedSavedList)
  const replaceSavedList = (value: SavedTabGroup[]) => {
    acceptedSavedList = value
    savedList[1](value)
  }
  const savedError = createSignal<string | null>(null)
  const savedLoading = createSignal(false)
  const savedMode = createSignal<'live' | 'manual'>('manual')
  const savedOpen = vi.fn(async () => true)
  const savedRename = vi.fn(async () => true)
  const savedRemove = vi.fn(async () => true)
  const savedSync = vi.fn(async () => true)
  const savedReload = vi.fn(async () => {})
  const saved = {
    currentGroups: () => acceptedSavedList,
    list: savedList,
    loading: savedLoading,
    error: savedError,
    syncMode: savedMode[0],
    hasPending: (id: string) => id === 'animals',
    isSyncing: () => false,
    open: savedOpen,
    rename: savedRename,
    remove: savedRemove,
    syncSaved: savedSync,
    reload: savedReload
  } as unknown as SavedTabGroups
  const openFile = vi.fn(async () => {})
  const closeEditors = vi.fn()
  // The app passes a signal setter, which returns what it stored.
  const setClipboardTarget = vi.fn<NonNullable<SidebarHost['setClipboardTarget']>>(
    target => target as unknown as void
  )
  const activateEditor = vi.fn()
  const applyMutation = vi.fn(async () => {})
  const notifyMutation = vi.fn()
  const resolveIcon = vi.fn(() => ({ icon: 'i-lucide-file-json', color: color[0]() }))
  const importFiles = vi.fn(async () => {})
  const pickImportFiles = vi.fn(async () => {})
  const featureGroups = {
    snapshot: () => ({ path: null, loading: false, choices: [], error: null }),
    open: vi.fn(async (_path: string) => {}),
    choose: vi.fn(async (_key: string) => {}),
    close: vi.fn(),
    seedMembers: vi.fn(async (_paths: readonly string[]): Promise<string[]> => [])
  }
  const vanillaImport = {
    snapshot: vi.fn(() => undefined),
    open: vi.fn(),
    close: vi.fn(),
    requestPacks: vi.fn(async () => {}),
    retry: vi.fn(),
    select: vi.fn(),
    back: vi.fn(),
    setOverwrite: vi.fn(),
    confirm: vi.fn(async () => {})
  }
  const problems = createSignal(
    new Map([
      ['BP', { severity: 1, count: 2 }],
      ['BP/one.json', { severity: 1, count: 2 }]
    ])
  )
  const toast = { add: vi.fn() }
  const host = {
    featureGroups,
    vanillaImport,
    get fs() {
      return project.project().fs
    },
    get projectKey() {
      return project.project().id
    },
    projectName: 'Project',
    projectPath: null,
    runtimeKind: 'web',
    packRoots: { behaviorPack: 'BP' },
    worldRoots: [],
    get refreshRevision() {
      return refresh[0]()
    },
    get activePath() {
      return activePath[0]()
    },
    get openEditors() {
      return editors[0]()
    },
    get revealRequest() {
      return reveal[0]()
    },
    get focusRequest() {
      return focus[0]()
    },
    get createRequest() {
      return create[0]()
    },
    gitStatus: null,
    get problems() {
      return problems[0]()
    },
    unusedFiles: new Map([
      ['BP/two.json', 'No file in the project references it.'],
      ['BP', 'Folders are never unused.']
    ]),
    listProjectFiles: () => ['BP/one.json', 'BP/two.json', 'loose.json'],
    resolveFileIcon: resolveIcon,
    openFile,
    setClipboardTarget,
    closeEditors,
    activateEditor,
    applyMutation,
    notifyMutation,
    importFiles,
    pickImportFiles,
    findInFolder: vi.fn(),
    revealInExplorer: vi.fn(),
    revealInFileManager: null,
    captureProjectOperation(): SidebarProjectOperation {
      const owner = project.currentProject()
      const epoch = acceptedActivation
      const isCurrent = () => project.currentProject() === owner && acceptedActivation === epoch
      const assertCurrent = () => {
        if (!isCurrent()) throw new Error('Stale project')
      }
      return {
        fs: owner.fs,
        isCurrent,
        assertCurrent,
        async run(work) {
          assertCurrent()
          const value = await work()
          assertCurrent()
          return value
        },
        async runWrite(work) {
          assertCurrent()
          return work()
        }
      }
    }
  } as unknown as SidebarHost
  const scope = createLifetime()
  scopes.push(scope)
  const bridge = scope.run(() =>
    useWorkbenchExplorer({
      host,
      toast,
      savedGroups: saved,
      clipboardStore: createExplorerClipboardStore(),
      touchedPaths: () => touched[0](),
      ownerRevision: () => activation[0]()
    })
  )!
  return {
    bridge,
    scope,
    host,
    featureGroups,
    vanillaImport,
    project,
    replaceActivation,
    list,
    fs,
    color,
    resolveIcon,
    activePath,
    editors,
    problems,
    closeEditors,
    setClipboardTarget,
    activateEditor,
    openFile,
    applyMutation,
    importFiles,
    pickImportFiles,
    savedOpen,
    savedRename,
    savedRemove,
    savedSync,
    replaceSavedList,
    savedError,
    savedMode,
    reveal,
    create,
    toast
  }
}
async function loaded(test: ReturnType<typeof fixture>) {
  await vi.waitFor(() =>
    expect(test.bridge.snapshot().rows.map(row => row.key)).toContain('loose.json')
  )
}

describe('Explorer session bridge', () => {
  it("groups file and vanilla imports in one Import submenu beside a folder's New items", async () => {
    const test = fixture()
    await loaded(test)
    const folderMenu = test.bridge.commands.prepareExplorerMenu('BP', ['BP'])
    expect(folderMenu[0]?.at(-1)).toMatchObject({ label: 'Import' })
    expect(folderMenu[0]?.at(-1)?.children?.map(group => group.map(item => item.label))).toEqual([
      ['Files…'],
      ['Vanilla File…', 'Vanilla Feature Group…']
    ])
    test.bridge.commands.runExplorerMenuItem(menuId(folderMenu, 'Vanilla Feature Group…'))
    expect(test.vanillaImport.open).toHaveBeenCalledWith('group')
    test.bridge.commands.runExplorerMenuItem(menuId(folderMenu, 'Files…'))
    expect(test.pickImportFiles).toHaveBeenCalledWith('BP')
    test.bridge.commands.runExplorerMenuItem(menuId(folderMenu, 'Vanilla File…'))
    expect(test.vanillaImport.open).toHaveBeenLastCalledWith('file')
    const fileMenu = test.bridge.commands.prepareExplorerMenu('loose.json', ['loose.json'])
    expect(fileMenu.flat().map(item => item.label)).not.toContain('Import')
    test.bridge.commands.selectVanillaImport('behavior_pack/entities/pig.json')
    test.bridge.commands.confirmVanillaImport()
    expect(test.vanillaImport.select).toHaveBeenCalledWith('behavior_pack/entities/pig.json')
    expect(test.vanillaImport.confirm).toHaveBeenCalled()
  })

  it("starts New File in the reported folder, falling back to the active file's parent", async () => {
    const test = fixture()
    await loaded(test)
    test.activePath[1](() => 'BP/two.json')
    test.create[1](() => ({ kind: 'file', serial: 1 }))
    await vi.waitFor(() =>
      expect(test.bridge.snapshot().inlineEdit).toMatchObject({ kind: 'create', parent: 'BP' })
    )
    test.bridge.commands.cancelExplorerInput()
    test.bridge.commands.setExplorerCreateTarget('BP/sub')
    test.create[1](() => ({ kind: 'file', serial: 2 }))
    await vi.waitFor(() =>
      expect(test.bridge.snapshot().inlineEdit).toMatchObject({ kind: 'create', parent: 'BP/sub' })
    )
  })

  it('publishes Edit clipboard commands for the rows of the focused tree', async () => {
    const test = fixture()
    await loaded(test)
    const publish = test.setClipboardTarget
    test.bridge.commands.setExplorerClipboardRows({ focused: 'loose.json', selected: [] })
    await whenSettled()
    expect(publish.mock.lastCall![0]).toMatchObject({ canCopy: true, canPaste: false })
    publish.mock.lastCall![0]!.cut()
    await whenSettled()
    expect(publish.mock.lastCall![0]).toMatchObject({ canCopy: true, canPaste: true })
    expect([...test.bridge.snapshot().decorations.cutPaths]).toEqual(['loose.json'])
    test.bridge.commands.setExplorerClipboardRows(null)
    await whenSettled()
    expect(publish).toHaveBeenLastCalledWith(null)
  })

  it('reveals a pack folder by expanding it and aligning it to the top of the tree', async () => {
    const test = fixture()
    await loaded(test)
    test.bridge.commands.revealExplorerEntry('BP')
    await vi.waitFor(() =>
      expect(test.bridge.snapshot().rows.map(row => row.key)).toContain('BP/one.json')
    )
    await vi.waitFor(() =>
      expect(test.bridge.snapshot().revealRequest).toMatchObject({
        key: 'BP',
        focus: true,
        align: 'start'
      })
    )
  })
  it('retains lazy tree loading and classifies requested mounted files without replacing rows', async () => {
    const test = fixture()
    await loaded(test)
    expect(test.list.mock.calls.map(call => call[0])).toEqual([''])
    expect(test.resolveIcon).not.toHaveBeenCalled()
    test.bridge.commands.expandExplorerEntry('BP')
    await vi.waitFor(() =>
      expect(test.bridge.snapshot().rows.map(row => row.key)).toContain('BP/one.json')
    )
    const row = test.bridge.snapshot().rows.find(row => row.key === 'BP/one.json')
    expect(row).toMatchObject({
      type: 'entry',
      depth: 1
    })
    const decorations = test.bridge.snapshot().decorations
    expect(decorations.problems.get('BP/one.json')).toEqual({ count: 2, severity: 1 })
    expect(decorations.agentChangedPaths.has('BP/one.json')).toBe(true)
    expect(decorations.agentChangedPaths.has('BP')).toBe(true)
    expect(decorations.dirtyPaths.has('BP/one.json')).toBe(true)
    expect(decorations.unusedFiles.get('BP/two.json')).toBe('No file in the project references it.')
    const rows = test.bridge.snapshot().rows
    test.problems[1](() => new Map([['BP/one.json', { severity: 2, count: 5 }]]))
    test.activePath[1](() => 'BP/two.json')
    await whenSettled()
    expect(test.bridge.snapshot().decorations.problems.get('BP/one.json')).toEqual({
      count: 5,
      severity: 2
    })
    expect(test.bridge.snapshot().decorations.activePath).toBe('BP/two.json')
    expect(test.bridge.snapshot().rows).toBe(rows)
    test.bridge.commands.requestExplorerFileIcon('BP/one.json')
    test.bridge.commands.requestExplorerFileIcon('BP/one.json')
    test.bridge.commands.requestExplorerFileIcon('unknown.json')
    await whenSettled()
    expect(test.bridge.snapshot().icons).toEqual({
      'BP/one.json': { icon: 'i-lucide-file-json', color: '#aa0000' }
    })
    expect(test.resolveIcon).toHaveBeenCalledTimes(1)
    test.color[1](() => '#00aa00')
    await whenSettled()
    expect(test.bridge.snapshot().icons['BP/one.json']?.color).toBe('#00aa00')
    expect(test.bridge.snapshot().rows).toBe(rows)
    test.bridge.commands.openExplorerEntry('BP/one.json')
    expect(test.openFile).toHaveBeenLastCalledWith('BP/one.json', {
      preview: true,
      side: false,
      preserveFocus: true
    })
    test.bridge.commands.openExplorerEntry('BP/one.json', { pinned: true, side: true })
    expect(test.openFile).toHaveBeenLastCalledWith('BP/one.json', {
      preview: false,
      side: true,
      preserveFocus: false
    })
  })

  it('resolves requested connected-file icons even when the files are outside the visible tree', async () => {
    const test = fixture()
    const path = 'RP/textures/fox.png'
    test.featureGroups.seedMembers.mockResolvedValue([path])
    test.host.listProjectFiles = () => ['loose.json', path]
    await loaded(test)
    const commands = test.bridge.commands
    commands.requestExplorerFileIcon(path)
    const menu = commands.prepareExplorerMenu('loose.json', ['loose.json'])
    commands.runExplorerMenuItem(menuId(menu, 'Delete'))
    await vi.waitFor(() =>
      expect(test.bridge.snapshot().deleteDialog.connected).toEqual([file(path)])
    )
    expect(test.resolveIcon).not.toHaveBeenCalled()
    commands.requestExplorerFileIcon(path)
    await whenSettled()
    expect(test.bridge.snapshot().icons[path]).toEqual({
      icon: 'i-lucide-file-json',
      color: '#aa0000'
    })
    commands.setExplorerDeleteOpen(false)
    await whenSettled()
    expect(test.bridge.snapshot().icons[path]).toBeUndefined()
  })

  it('preserves an active file filter for passive editor changes and clears it for explicit reveals', async () => {
    const test = fixture()
    await loaded(test)
    test.bridge.commands.setExplorerFilter('two')
    await vi.waitFor(() =>
      expect(test.bridge.snapshot().filter).toMatchObject({ active: true, count: 1 })
    )
    expect(test.bridge.snapshot().rows.map(row => row.key)).toEqual(['BP', 'BP/two.json'])
    test.activePath[1](() => 'loose.json')
    await whenSettled()
    expect(test.bridge.snapshot().filter.query).toBe('two')
    expect(test.bridge.snapshot().revealRequest).toBeNull()
    test.reveal[1](() => ({ serial: 3, path: 'loose.json' }))
    await vi.waitFor(() =>
      expect(test.bridge.snapshot().revealRequest).toMatchObject({
        key: 'loose.json',
        focus: true,
        align: 'center'
      })
    )
    expect(test.bridge.snapshot().filter.query).toBe('')
  })

  it('starts an inline rename for a keyed entry and ignores unknown keys', async () => {
    const test = fixture()
    await loaded(test)
    test.bridge.commands.renameExplorerEntry('missing.json')
    await whenSettled()
    expect(test.bridge.snapshot().inlineEdit).toBeNull()
    test.bridge.commands.renameExplorerEntry('loose.json')
    await whenSettled()
    expect(test.bridge.snapshot().inlineEdit).toMatchObject({
      kind: 'rename',
      key: 'loose.json',
      value: 'loose.json'
    })
  })

  it('invalidates prepared context actions and original inline/delete prompts on same-key activation replacement', async () => {
    const test = fixture()
    await loaded(test)
    const oldRevision = test.bridge.snapshot().revision
    const oldMenu = test.bridge.commands.prepareExplorerMenu('loose.json', ['loose.json'])
    test.bridge.commands.runExplorerMenuItem(menuId(oldMenu, 'Rename…'))
    await whenSettled()
    expect(test.bridge.snapshot().inlineEdit).toMatchObject({ kind: 'rename', key: 'loose.json' })
    const deleteMenu = test.bridge.commands.prepareExplorerMenu('loose.json', ['loose.json'])
    test.bridge.commands.runExplorerMenuItem(menuId(deleteMenu, 'Delete'))
    await whenSettled()
    expect(test.bridge.snapshot().deleteDialog.open).toBe(true)
    test.replaceActivation()
    await whenSettled()
    expect(test.bridge.snapshot().revision).toBeGreaterThan(oldRevision)
    expect(test.bridge.snapshot().inlineEdit).toBeNull()
    expect(test.bridge.snapshot().deleteDialog.open).toBe(false)
    test.bridge.commands.runExplorerMenuItem(menuId(oldMenu, 'Open'))
    test.bridge.commands.setExplorerInput('replacement.json')
    test.bridge.commands.commitExplorerInput()
    test.bridge.commands.confirmExplorerDelete()
    await whenSettled()
    expect(test.openFile).not.toHaveBeenCalled()
    expect(test.applyMutation).not.toHaveBeenCalled()
    expect(test.fs.createFile).not.toHaveBeenCalled()
  })

  it('does not move an admitted drag into the replacement project and delegates imports to the shared importer', async () => {
    const test = fixture()
    await loaded(test)
    expect(test.bridge.commands.beginExplorerDrag('loose.json', ['loose.json'])).toEqual({
      path: 'loose.json',
      entryKind: 'file',
      paths: ['loose.json']
    })
    test.project.select(() => ({ ...test.project.currentProject() }))
    test.bridge.commands.moveExplorerEntries(['loose.json'], 'BP')
    await whenSettled()
    expect(test.applyMutation).not.toHaveBeenCalled()
    expect(test.fs.exists).not.toHaveBeenCalled()
    test.bridge.commands.endExplorerDrag()
    const files = [new File(['archive'], 'pack.mcpack')]
    test.bridge.commands.importExplorerFiles(files, '')
    expect(test.importFiles).toHaveBeenCalledExactlyOnceWith(files, '')
  })

  it('moves only entries of the drag in progress and rejects unadmitted or completed ones', async () => {
    const test = fixture()
    await loaded(test)
    test.bridge.commands.moveExplorerEntries(['loose.json'], 'BP')
    expect(test.fs.exists).not.toHaveBeenCalled()
    test.bridge.commands.beginExplorerDrag('loose.json', ['loose.json'])
    test.bridge.commands.moveExplorerEntries(['loose.json'], 'BP')
    test.bridge.commands.endExplorerDrag()
    await vi.waitFor(() => expect(test.applyMutation).toHaveBeenCalledOnce())
    test.bridge.commands.moveExplorerEntries(['loose.json'], 'BP')
    expect(test.fs.exists).toHaveBeenCalledOnce()
    expect(test.applyMutation).toHaveBeenCalledTimes(1)
  })

  it('keeps editor pane identity when one resource is open in multiple panes', async () => {
    const test = fixture()
    await loaded(test)
    expect(test.bridge.snapshot().openEditors.rows.map(row => row.key)).toEqual([
      'group:left',
      'left:one',
      'left:two',
      'group:right',
      'right:one'
    ])
    expect(test.bridge.snapshot().openEditors.dirtyCount).toBe(2)
    test.bridge.commands.openExplorerEditor('right:one')
    expect(test.activateEditor).toHaveBeenCalledExactlyOnceWith('right', 'one')
    const menu = test.bridge.commands.prepareOpenEditorsMenu('left:one', ['right:one'])
    test.bridge.commands.runExplorerMenuItem(menuId(menu, 'Close Others'))
    expect(test.closeEditors).toHaveBeenLastCalledWith([test.editors[0]()[1]])
    test.bridge.commands.closeExplorerEditors(['group:right'])
    expect(test.closeEditors).toHaveBeenLastCalledWith([test.editors[0]()[2]])
  })

  it('delegates saved group opening, manual sync, and rename to the existing provider', async () => {
    const test = fixture()
    await loaded(test)
    expect(test.bridge.snapshot().savedGroups.rows).toEqual([
      {
        id: 'animals',
        name: 'Animals',
        memberPaths: ['BP/one.json'],
        pending: true,
        syncing: false
      }
    ])
    test.bridge.commands.openSavedExplorerGroup('animals')
    expect(test.savedOpen).toHaveBeenCalledExactlyOnceWith('animals')
    await whenSettled()
    let menu = test.bridge.commands.prepareSavedExplorerGroupMenu('animals')
    test.bridge.commands.runExplorerMenuItem(menuId(menu, 'Save Tab Group'))
    expect(test.savedSync).toHaveBeenCalledExactlyOnceWith('animals')
    await whenSettled()
    menu = test.bridge.commands.prepareSavedExplorerGroupMenu('animals')
    test.bridge.commands.runExplorerMenuItem(menuId(menu, 'Rename Saved Group'))
    await whenSettled()
    expect(test.bridge.snapshot().savedGroups.rename).toEqual({ id: 'animals', name: 'Animals' })
    test.bridge.commands.renameSavedExplorerGroup('Creatures')
    expect(test.savedRename).toHaveBeenCalledExactlyOnceWith('animals', 'Creatures')
    await whenSettled()
    expect(test.bridge.snapshot().savedGroups.rename).toBeNull()
    await whenSettled()
    test.savedMode[1](() => 'live')
    await whenSettled()
    menu = test.bridge.commands.prepareSavedExplorerGroupMenu('animals')
    const save = menu.flat().find(item => item.label === 'Save Tab Group')!
    expect(save.disabled).toBe(true)
    test.bridge.commands.runExplorerMenuItem(save.id)
    expect(test.savedSync).toHaveBeenCalledTimes(1)
  })

  it('accepts one saved-group open until its pending operation settles', async () => {
    const test = fixture()
    await loaded(test)
    const pending = Promise.withResolvers<boolean>()
    test.savedOpen.mockReturnValueOnce(pending.promise)
    test.bridge.commands.openSavedExplorerGroup('animals')
    test.bridge.commands.openSavedExplorerGroup('animals')
    expect(test.savedOpen).toHaveBeenCalledExactlyOnceWith('animals')
    await whenSettled()
    expect(test.bridge.snapshot().savedGroups.pendingId).toBe('animals')
    test.bridge.commands.openSavedExplorerGroup('animals')
    expect(test.savedOpen).toHaveBeenCalledOnce()
    pending.resolve(true)
    await vi.waitFor(() => expect(test.bridge.snapshot().savedGroups.pendingId).toBeNull())
    test.bridge.commands.openSavedExplorerGroup('animals')
    expect(test.savedOpen).toHaveBeenCalledTimes(2)
  })

  it.each(['reported', 'rejected'] as const)(
    'retains a saved bookmark and reports its %s removal failure',
    async failure => {
      const test = fixture()
      await loaded(test)
      test.savedRemove.mockImplementationOnce(async () => {
        if (failure === 'rejected') throw new Error('The project is read-only')
        test.savedError[1]('The project is read-only')
        return false
      })
      const menu = test.bridge.commands.prepareSavedExplorerGroupMenu('animals')
      test.bridge.commands.runExplorerMenuItem(menuId(menu, 'Remove Saved Group'))
      await vi.waitFor(() =>
        expect(test.toast.add).toHaveBeenCalledWith({
          title: 'Could not remove saved group',
          description: 'The project is read-only',
          color: 'error'
        })
      )
      expect(test.savedRemove).toHaveBeenCalledExactlyOnceWith('animals')
      expect(test.bridge.snapshot().savedGroups.rows).toEqual([
        expect.objectContaining({ id: 'animals', name: 'Animals' })
      ])
      expect(test.bridge.snapshot().savedGroups.pendingId).toBeNull()
    }
  )

  it('drops stale saved-group menus and rename dialogs even when the replacement reuses the group ID', async () => {
    const test = fixture()
    await loaded(test)
    const menu = test.bridge.commands.prepareSavedExplorerGroupMenu('animals')
    test.bridge.commands.runExplorerMenuItem(menuId(menu, 'Rename Saved Group'))
    test.project.select(() => ({ ...test.project.currentProject() }))
    test.replaceSavedList([savedGroup('animals', 'Replacement')])
    test.bridge.commands.renameSavedExplorerGroup('Wrong project')
    test.bridge.commands.runExplorerMenuItem(menuId(menu, 'Remove Saved Group'))
    expect(test.savedRename).not.toHaveBeenCalled()
    expect(test.savedRemove).not.toHaveBeenCalled()
    await whenSettled() // Publish the replacement project's rows before starting its new UI gesture.
    const task = Promise.withResolvers<boolean>()
    test.savedOpen.mockImplementationOnce(() => task.promise)
    test.bridge.commands.openSavedExplorerGroup('animals')
    await whenSettled()
    expect(test.bridge.snapshot().savedGroups.pendingId).toBe('animals')
    test.replaceActivation()
    test.savedError[1](() => 'Replacement project error')
    task.resolve(false)
    await whenSettled()
    expect(test.bridge.snapshot().savedGroups.pendingId).toBeNull()
    expect(test.toast.add).not.toHaveBeenCalled()
  })

  it('does not publish stale reveal results or keep commands live after scope disposal', async () => {
    const test = fixture()
    await loaded(test)
    const delayed = Promise.withResolvers<ReturnType<typeof file>[]>()
    test.list.mockImplementationOnce(() => delayed.promise)
    test.reveal[1](() => ({ serial: 1, path: 'BP/one.json' }))
    await whenSettled()
    test.replaceActivation()
    delayed.resolve([file('BP/one.json')])
    await whenSettled()
    await whenSettled()
    expect(test.bridge.snapshot().revealRequest).toBeNull()
    test.scope.dispose()
    test.bridge.commands.createExplorerEntry('file')
    test.bridge.commands.openExplorerEntry('loose.json')
    test.bridge.commands.openSavedExplorerGroup('animals')
    test.bridge.commands.importExplorerFiles([new File(['x'], 'x.txt')], '')
    expect(test.fs.createFile).not.toHaveBeenCalled()
    expect(test.openFile).not.toHaveBeenCalled()
    expect(test.savedOpen).not.toHaveBeenCalled()
    expect(test.importFiles).not.toHaveBeenCalled()
  })
})

it('dispatches Open as Feature Group from a file menu and retires old menu callbacks', async () => {
  const test = fixture()
  await loaded(test)
  const prepared = test.bridge.commands.prepareExplorerMenu('loose.json', ['loose.json'])
  const id = menuId(prepared, 'Open as Feature Group…')
  test.bridge.commands.runExplorerMenuItem(id)
  expect(test.featureGroups.open).toHaveBeenCalledWith('loose.json')
  test.bridge.commands.chooseExplorerFeatureGroup('feature:cow')
  expect(test.featureGroups.choose).toHaveBeenCalledWith('feature:cow')
  test.bridge.commands.closeExplorerFeatureGroup()
  expect(test.featureGroups.close).toHaveBeenCalledOnce()
  const old = test.bridge.commands.prepareExplorerMenu('loose.json', ['loose.json'])
  test.replaceActivation()
  test.bridge.commands.runExplorerMenuItem(menuId(old, 'Open as Feature Group…'))
  expect(test.featureGroups.open).toHaveBeenCalledOnce()
  test.scope.dispose()
  test.bridge.commands.closeExplorerFeatureGroup()
  expect(test.featureGroups.close).toHaveBeenCalledOnce()
})

it.each(['loose', 'two'])('reveals the real pack directory while filtering for %s', async query => {
  const test = fixture()
  await loaded(test)
  test.bridge.commands.setExplorerFilter(query)
  await vi.waitFor(() => expect(test.bridge.snapshot().filter.active).toBe(true))
  test.bridge.commands.revealExplorerEntry('BP')
  await vi.waitFor(() => expect(test.bridge.snapshot().filter.query).toBe(''))
  await vi.waitFor(() =>
    expect(test.bridge.snapshot().rows.map(row => row.key)).toContain('BP/one.json')
  )
  expect(test.bridge.snapshot().revealRequest).toMatchObject({
    key: 'BP',
    focus: true,
    align: 'start'
  })
})

it('keeps the most recent reveal when a slow ancestor finishes loading', async () => {
  const test = fixture()
  await loaded(test)
  const delayed = Promise.withResolvers<ReturnType<typeof file>[]>()
  test.list.mockImplementationOnce(() => delayed.promise)
  test.reveal[1]({ serial: 1, path: 'BP/one.json' })
  await vi.waitFor(() => expect(test.list).toHaveBeenCalledWith('BP'))
  test.reveal[1]({ serial: 2, path: 'loose.json' })
  await vi.waitFor(() => expect(test.bridge.snapshot().revealRequest?.key).toBe('loose.json'))
  delayed.resolve([file('BP/one.json')])
  await vi.waitFor(() =>
    expect(test.bridge.snapshot().rows.map(row => row.key)).toContain('BP/one.json')
  )
  await whenSettled()
  expect(test.bridge.snapshot().revealRequest?.key).toBe('loose.json')
})

it('does not refocus a pack after the user starts another search during expansion', async () => {
  const test = fixture()
  await loaded(test)
  const delayed = Promise.withResolvers<ReturnType<typeof file>[]>()
  test.list.mockImplementationOnce(() => delayed.promise)
  test.bridge.commands.revealExplorerEntry('BP')
  await vi.waitFor(() => expect(test.list).toHaveBeenCalledWith('BP'))
  await whenSettled()
  const before = test.bridge.snapshot().revealRequest
  test.bridge.commands.setExplorerFilter('two')
  await vi.waitFor(() => expect(test.bridge.snapshot().filter.active).toBe(true))
  delayed.resolve([file('BP/two.json')])
  await new Promise(resolve => setTimeout(resolve, 0))
  await whenSettled()
  expect(test.bridge.snapshot().revealRequest).toEqual(before)
  expect(before).toMatchObject({ key: 'BP', focus: true, align: 'start' })
})

it('lists a pack only once across repeated clicks during loading', async () => {
  const test = fixture()
  await loaded(test)
  const delayed = Promise.withResolvers<ReturnType<typeof file>[]>()
  test.list.mockImplementationOnce(() => delayed.promise)
  test.bridge.commands.revealExplorerEntry('BP')
  await whenSettled()
  test.bridge.commands.revealExplorerEntry('BP')
  delayed.resolve([file('BP/one.json')])
  await vi.waitFor(() =>
    expect(test.bridge.snapshot().rows.map(row => row.key)).toContain('BP/one.json')
  )
  expect(test.list.mock.calls.filter(([path]) => path === 'BP')).toHaveLength(1)
})
