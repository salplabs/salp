// @vitest-environment jsdom
import { WorkspaceMove } from '@salplabs/ide-core/workspace'
import type { ExplorerHost } from './explorerHost'
import { createTestProjectWorkspace } from '../../../test/projectWorkspace'
import { whenSettled } from '~/shared/settled'
import { createLifetime } from '~/shared/owner'
import { createSignal } from '@solidjs/signals'

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ProjectFileSystem } from '@salplabs/ide-runtime/protocol'
import type { SidebarOpenEditor, SidebarProjectOperation } from '~/shell/sidebar/sidebarHost'
import { createExplorerClipboardStore } from './explorerClipboard'
import type { SavedTabGroups } from '~/workbench/tabs/useSavedTabGroups'
import type { SavedTabGroup } from '~/workbench/tabs/savedTabGroups'
import type { MenuItem } from '@salplabs/ui'
import { createKeySet } from '@salplabs/ui/key-set'
import { followChanges } from '../../../test/testState'
import { createExplorer } from './explorer'
import { latePart } from '../../../test/latePart'

vi.mock('~/files/bedrockFileTypes', () => ({ bedrockFileType: () => null }))

const scopes: ReturnType<typeof createLifetime>[] = []
afterEach(() => {
  scopes.splice(0).forEach(scope => scope.dispose())
  localStorage.clear()
})
/** Chooses an item of a menu, wherever it is. */
function choose(groups: readonly (readonly MenuItem[])[], label: string): boolean {
  return groups.flat().some(item => {
    if (item.label !== label) return !!item.children && choose(item.children, label)
    item.onSelect?.()
    return true
  })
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
let projects = 0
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
    id: `project-${projects++}`
  })
  let acceptedActivation = 0
  const [activation, setActivation] = createSignal(0)
  const replaceActivation = () => setActivation(++acceptedActivation)
  const [activePath, setActivePath] = createSignal<string | null>(null)
  const [shown, setShown] = createSignal(true)
  const [reveal, setReveal] = createSignal<ExplorerHost['revealRequest']>(null)
  const [focus, setFocus] = createSignal<ExplorerHost['focusRequest']>(null)
  const [create, setCreate] = createSignal<ExplorerHost['createRequest']>(null)
  const [refresh] = createSignal(0)
  const [color, setColor] = createSignal('#aa0000')
  const [touched, setTouched] = createSignal(['BP/one.json'])
  const [editors] = createSignal<SidebarOpenEditor[]>([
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
  const [savedList, setSavedList] = createSignal(acceptedSavedList)
  const replaceSavedList = (value: SavedTabGroup[]) => {
    acceptedSavedList = value
    setSavedList(value)
  }
  const [savedError, setSavedError] = createSignal<string | null>(null)
  const [savedLoading] = createSignal(false)
  const [savedMode, setSavedMode] = createSignal<'live' | 'manual'>('manual')
  const savedOpen = vi.fn(async () => true)
  const savedRename = vi.fn(async () => true)
  const savedRemove = vi.fn(async () => true)
  const savedSync = vi.fn(async () => true)
  const savedReload = vi.fn(async () => {})
  const saved = {
    listNow: () => acceptedSavedList,
    list: savedList,
    loading: savedLoading,
    error: savedError,
    syncMode: savedMode,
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
  const setClipboardTarget = vi.fn<NonNullable<ExplorerHost['setClipboardTarget']>>(
    target => target as unknown as void
  )
  const activateEditor = vi.fn()
  const applyMutation = vi.fn(async () => {})
  const resolveIcon = vi.fn(() => ({ icon: 'i-lucide-file-json', color: color() }))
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
  const [problems, setProblems] = createSignal(
    new Map([
      ['BP', { severity: 1, count: 2 }],
      ['BP/one.json', { severity: 1, count: 2 }]
    ])
  )
  const toast = { add: vi.fn() }
  const [unsaved, setUnsaved] = createSignal(['BP/one.json'])
  const host = {
    openers: [],
    unsavedPaths: createKeySet(unsaved),
    featureGroups,
    vanillaImport: latePart(vanillaImport),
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
    revisionNow: refresh,
    get refreshRevision() {
      return refresh()
    },
    get activePath() {
      return activePath()
    },
    get openEditors() {
      return editors()
    },
    get revealRequest() {
      return reveal()
    },
    get focusRequest() {
      return focus()
    },
    get createRequest() {
      return create()
    },
    gitStatus: null,
    get problems() {
      return problems()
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
    importFiles,
    pickImportFiles,
    findInFolder: vi.fn(),
    revealInExplorer: vi.fn(),
    revealInFileManager: null,
    captureProjectOperation(): SidebarProjectOperation {
      const owner = project.projectNow()
      const epoch = acceptedActivation
      const isCurrent = () => project.projectNow() === owner && acceptedActivation === epoch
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
  } as unknown as ExplorerHost
  const scope = createLifetime()
  scopes.push(scope)
  let moved: (move: WorkspaceMove) => void = () => {}
  const explorer = scope.run(() =>
    createExplorer({
      host,
      toast,
      savedGroups: saved,
      subscribeMoves(listener) {
        moved = listener
        return () => {
          moved = () => {}
        }
      },
      clipboardStore: createExplorerClipboardStore(),
      touchedPaths: () => touched(),
      shown,
      ownerRevision: () => activation()
    })
  )!
  const row = (key: string) => {
    const found = explorer.rows().find(row => row.key === key)
    if (found?.type !== 'entry') throw new Error(`No row for ${key}`)
    return found
  }
  return {
    explorer,
    moved,
    row,
    scope,
    host,
    featureGroups,
    vanillaImport,
    project,
    replaceActivation,
    list,
    fs,
    setColor,
    resolveIcon,
    setActivePath,
    setShown,
    editors,
    setUnsaved,
    setTouched,
    setProblems,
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
    setSavedError,
    setSavedMode,
    setReveal,
    setFocus,
    setCreate,
    toast
  }
}
async function loaded(test: ReturnType<typeof fixture>) {
  await vi.waitFor(() => expect(test.explorer.rows().map(row => row.key)).toContain('loose.json'))
}

describe('the Explorer', () => {
  it("groups file and vanilla imports in one Import submenu beside a folder's New items", async () => {
    const test = fixture()
    await loaded(test)
    const folderMenu = test.explorer.menu(test.row('BP'), [test.row('BP')])
    expect(folderMenu[0]?.at(-1)).toMatchObject({ label: 'Import' })
    expect(folderMenu[0]?.at(-1)?.children?.map(group => group.map(item => item.label))).toEqual([
      ['Files…'],
      ['Vanilla File…', 'Vanilla Feature Group…']
    ])
    choose(folderMenu, 'Vanilla Feature Group…')
    await vi.waitFor(() => expect(test.vanillaImport.open).toHaveBeenCalledWith('group'))
    choose(folderMenu, 'Files…')
    expect(test.pickImportFiles).toHaveBeenCalledWith('BP')
    choose(folderMenu, 'Vanilla File…')
    await vi.waitFor(() => expect(test.vanillaImport.open).toHaveBeenLastCalledWith('file'))
    const fileMenu = test.explorer.menu(test.row('loose.json'), [test.row('loose.json')])
    expect(fileMenu.flat().map(item => item.label)).not.toContain('Import')
  })

  it("starts New File in the reported folder, falling back to the active file's parent", async () => {
    const test = fixture()
    await loaded(test)
    test.setActivePath(() => 'BP/two.json')
    test.setCreate(() => ({ kind: 'file', serial: 1 }))
    await vi.waitFor(() =>
      expect(test.explorer.input.creating()).toEqual({ kind: 'file', parent: 'BP' })
    )
    test.explorer.input.cancel()
    test.explorer.expand(test.row('BP'))
    await vi.waitFor(() => expect(test.row('BP/one.json')).toBeTruthy())
    test.setActivePath(null)
    test.explorer.setFocused('BP/one.json')
    await whenSettled()
    test.setCreate(() => ({ kind: 'file', serial: 2 }))
    await vi.waitFor(() =>
      expect(test.explorer.input.creating()).toEqual({ kind: 'file', parent: 'BP' })
    )
  })

  it('publishes Edit clipboard commands for the rows of the focused tree', async () => {
    const test = fixture()
    await loaded(test)
    const publish = test.setClipboardTarget
    test.explorer.setFocused('loose.json')
    test.explorer.setOwnsEdit(true)
    await whenSettled()
    expect(publish.mock.lastCall![0]).toMatchObject({ canCopy: true, canPaste: false })
    publish.mock.lastCall![0]!.cut()
    await whenSettled()
    expect(publish.mock.lastCall![0]).toMatchObject({ canCopy: true, canPaste: true })
    expect([...test.explorer.decorations().cut!]).toEqual(['loose.json'])
    test.explorer.setOwnsEdit(false)
    await whenSettled()
    expect(publish).toHaveBeenLastCalledWith(null)
  })

  it('reveals a pack folder by expanding it and aligning it to the top of the tree', async () => {
    const test = fixture()
    await loaded(test)
    test.explorer.revealPack('BP')
    await vi.waitFor(() =>
      expect(test.explorer.rows().map(row => row.key)).toContain('BP/one.json')
    )
    await vi.waitFor(() =>
      expect(test.explorer.revealRequest()).toMatchObject({
        key: 'BP',
        focus: true,
        align: 'start'
      })
    )
  })
  it('retains lazy tree loading and classifies files without replacing rows', async () => {
    const test = fixture()
    await loaded(test)
    expect(test.list.mock.calls.map(call => call[0])).toEqual([''])
    expect(test.resolveIcon).not.toHaveBeenCalled()
    test.explorer.expand(test.row('BP'))
    await vi.waitFor(() =>
      expect(test.explorer.rows().map(row => row.key)).toContain('BP/one.json')
    )
    const row = test.explorer.rows().find(row => row.key === 'BP/one.json')
    expect(row).toMatchObject({
      type: 'entry',
      depth: 1
    })
    const decorations = test.explorer.decorations()
    expect(decorations.problems.get('BP/one.json')).toEqual({ count: 2, severity: 1 })
    expect({ ...decorations.agentPaths }).toEqual({ 'BP/one.json': true, BP: true })
    expect({ ...decorations.unsavedPaths }).toEqual({ 'BP/one.json': true })
    expect(decorations.unused!.get('BP/two.json')).toBe('No file in the project references it.')
    const rows = test.explorer.rows()
    test.setProblems(() => new Map([['BP/one.json', { severity: 2, count: 5 }]]))
    test.setActivePath(() => 'BP/two.json')
    await vi.waitFor(() =>
      expect({ ...test.explorer.activePaths }).toEqual({ 'BP/two.json': true })
    )
    expect(test.explorer.decorations().problems.get('BP/one.json')).toEqual({
      count: 5,
      severity: 2
    })
    expect(test.explorer.rows()).toBe(rows)
    const icon = () => test.explorer.resolveIcon('BP/one.json', 'file')
    expect(icon()).toEqual({ icon: 'i-lucide-file-json', color: '#aa0000' })
    test.setColor(() => '#00aa00')
    await whenSettled()
    expect(icon().color).toBe('#00aa00')
    expect(test.explorer.rows()).toBe(rows)
    test.explorer.open(test.row('BP/one.json'))
    expect(test.openFile).toHaveBeenLastCalledWith('BP/one.json', {
      preview: true,
      side: false,
      preserveFocus: true
    })
    test.explorer.open(test.row('BP/one.json'), { pinned: true, side: true })
    expect(test.openFile).toHaveBeenLastCalledWith('BP/one.json', {
      preview: false,
      side: true,
      preserveFocus: false
    })
  })

  it('reaches only the rows of the files that got unsaved or that the agent changed', async () => {
    const test = fixture()
    await loaded(test)
    const { decorations } = test.explorer
    const { unsavedPaths, agentPaths } = decorations()
    const row = (path: string) => ({
      get dirty() {
        return unsavedPaths[path]
      },
      get agent() {
        return agentPaths[path]
      }
    })
    const changed = await followChanges({
      one: row('BP/one.json'),
      two: row('BP/two.json'),
      folder: row('BP'),
      decorations
    })
    expect(await changed(() => test.setUnsaved(['BP/one.json', 'BP/two.json']))).toEqual([
      'two.dirty'
    ])
    expect(await changed(() => test.setTouched(['BP/one.json', 'BP/two.json']))).toEqual([
      'two.agent'
    ])
  })

  it('follows the active tab only while it shows, and catches up when it does', async () => {
    const test = fixture()
    await loaded(test)
    test.setShown(false)
    test.setActivePath(() => 'BP/one.json')
    await new Promise(resolve => setTimeout(resolve, 50))
    test.setActivePath(() => 'BP/two.json')
    await new Promise(resolve => setTimeout(resolve, 50))
    expect({ ...test.explorer.activePaths }).toEqual({})
    expect(test.explorer.revealRequest()).toBeNull()
    test.setShown(true)
    await vi.waitFor(() =>
      expect(test.explorer.revealRequest()).toMatchObject({ key: 'BP/two.json', focus: false })
    )
    expect({ ...test.explorer.activePaths }).toEqual({ 'BP/two.json': true })
    // Showing it again for the same tab leaves the tree where the user scrolled it.
    const request = test.explorer.revealRequest()
    test.setShown(false)
    await new Promise(resolve => setTimeout(resolve, 50))
    test.setShown(true)
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(test.explorer.revealRequest()).toBe(request)
  })

  it('goes to the active file when a hidden Explorer opens with the focus', async () => {
    const test = fixture()
    await loaded(test)
    test.setShown(false)
    test.setActivePath(() => 'BP/two.json')
    await new Promise(resolve => setTimeout(resolve, 50))
    test.setShown(true)
    await whenSettled()
    test.setFocus(() => ({ pane: 'explorer', serial: 1 }))
    await vi.waitFor(() =>
      expect(test.explorer.revealRequest()).toMatchObject({ key: 'BP/two.json', focus: true })
    )
  })

  it('creates a file next to the active one when the Explorer was hidden meanwhile', async () => {
    const test = fixture()
    await loaded(test)
    test.explorer.setFocused('loose.json')
    test.setShown(false)
    test.setActivePath(() => 'BP/two.json')
    await new Promise(resolve => setTimeout(resolve, 50))
    test.setShown(true)
    test.setCreate(() => ({ kind: 'file', serial: 1 }))
    await vi.waitFor(() =>
      expect(test.explorer.input.creating()).toEqual({ kind: 'file', parent: 'BP' })
    )
  })

  it('preserves an active file filter for passive editor changes and clears it for explicit reveals', async () => {
    const test = fixture()
    await loaded(test)
    test.explorer.filter.setQuery('two')
    await vi.waitFor(() =>
      expect([test.explorer.filter.active(), test.explorer.filter.count()]).toEqual([true, 1])
    )
    expect(test.explorer.rows().map(row => row.key)).toEqual(['BP', 'BP/two.json'])
    test.setActivePath(() => 'loose.json')
    await whenSettled()
    expect(test.explorer.filter.query()).toBe('two')
    expect(test.explorer.revealRequest()).toBeNull()
    test.setReveal(() => ({ serial: 3, path: 'loose.json' }))
    await vi.waitFor(() =>
      expect(test.explorer.revealRequest()).toMatchObject({
        key: 'loose.json',
        focus: true,
        align: 'center'
      })
    )
    expect(test.explorer.filter.query()).toBe('')
  })

  it('starts an inline rename for a keyed entry and leaves the name being typed alone', async () => {
    const test = fixture()
    await loaded(test)
    test.explorer.rename(test.row('loose.json'))
    await whenSettled()
    expect(test.explorer.input.renaming()).toBe('loose.json')
    expect(test.explorer.input.value()).toBe('loose.json')
  })

  it('invalidates prepared context actions and original inline/delete prompts on same-key activation replacement', async () => {
    const test = fixture()
    await loaded(test)
    test.explorer.setFocused('loose.json')
    test.explorer.setSelection(['loose.json'])
    const oldMenu = test.explorer.menu(test.row('loose.json'), [test.row('loose.json')])
    choose(oldMenu, 'Rename…')
    await whenSettled()
    expect(test.explorer.input.renaming()).toBe('loose.json')
    const deleteMenu = test.explorer.menu(test.row('loose.json'), [test.row('loose.json')])
    choose(deleteMenu, 'Delete')
    await whenSettled()
    expect(test.explorer.deletion.dialog().open).toBe(true)
    test.replaceActivation()
    await whenSettled()
    expect(test.explorer.focused()).toBeNull()
    expect(test.explorer.selection()).toEqual([])
    expect(test.explorer.input.renaming()).toBeNull()
    expect(test.explorer.deletion.dialog().open).toBe(false)
    choose(oldMenu, 'Open')
    test.explorer.input.setValue('replacement.json')
    test.explorer.input.commit()
    test.explorer.deletion.confirm()
    await whenSettled()
    expect(test.openFile).not.toHaveBeenCalled()
    expect(test.applyMutation).not.toHaveBeenCalled()
    expect(test.fs.createFile).not.toHaveBeenCalled()
  })

  it('does not move an admitted drag into the replacement project and delegates imports to the shared importer', async () => {
    const test = fixture()
    await loaded(test)
    expect(test.explorer.startDrag(test.row('loose.json'))).toEqual({
      path: 'loose.json',
      entryKind: 'file',
      paths: ['loose.json']
    })
    test.project.select(() => ({ ...test.project.projectNow() }))
    test.explorer.dropInto('BP')
    await whenSettled()
    expect(test.applyMutation).not.toHaveBeenCalled()
    expect(test.fs.exists).not.toHaveBeenCalled()
    test.explorer.endDrag()
    const files = [new File(['archive'], 'pack.mcpack')]
    test.explorer.importFiles(files, '')
    expect(test.importFiles).toHaveBeenCalledExactlyOnceWith(files, '')
  })

  it('moves only entries of the drag in progress and rejects unadmitted or completed ones', async () => {
    const test = fixture()
    await loaded(test)
    test.explorer.dropInto('BP')
    expect(test.fs.exists).not.toHaveBeenCalled()
    test.explorer.startDrag(test.row('loose.json'))
    test.explorer.dropInto('BP')
    test.explorer.endDrag()
    await vi.waitFor(() => expect(test.applyMutation).toHaveBeenCalledOnce())
    test.explorer.dropInto('BP')
    expect(test.fs.exists).toHaveBeenCalledOnce()
    expect(test.applyMutation).toHaveBeenCalledTimes(1)
  })

  it('closes only the selected panes in tree order even when their resource is shared', async () => {
    const test = fixture()
    await loaded(test)
    const editors = test.explorer.openEditors
    const rows = editors.rows()
    const targets = rows.filter(row => row.key === 'group:right' || row.key === 'left:two')
    expect(choose(editors.menu(targets[0]!, targets), 'Close 2 Editors')).toBe(true)
    expect(test.closeEditors).toHaveBeenCalledExactlyOnceWith(test.editors().slice(1))
  })

  it('keeps editor pane identity when one resource is open in multiple panes', async () => {
    const test = fixture()
    await loaded(test)
    expect(test.explorer.openEditors.rows().map(row => row.key)).toEqual([
      'group:left',
      'left:one',
      'left:two',
      'group:right',
      'right:one'
    ])
    expect(test.explorer.openEditors.dirtyCount()).toBe(2)
    const { openEditors } = test.explorer
    const row = (key: string) => openEditors.rows().find(row => row.key === key)!
    openEditors.open(row('right:one'))
    expect(test.activateEditor).toHaveBeenCalledExactlyOnceWith('right', 'one')
    const menu = openEditors.menu(row('left:one'), [row('right:one')])
    choose(menu, 'Close Others')
    expect(test.closeEditors).toHaveBeenLastCalledWith([test.editors()[1]])
    openEditors.close([row('group:right')])
    expect(test.closeEditors).toHaveBeenLastCalledWith([test.editors()[2]])
    expect(openEditors.any()).toBe(true)
    openEditors.closeAll()
    expect(test.closeEditors).toHaveBeenLastCalledWith(test.editors())
    test.project.select(() => ({ ...test.project.projectNow() }))
    choose(menu, 'Close All')
    expect(test.closeEditors).toHaveBeenCalledTimes(3)
  })

  it('delegates saved group opening, manual sync, and rename to the existing provider', async () => {
    const test = fixture()
    await loaded(test)
    const saved = test.explorer.savedGroups!
    expect(saved.hasPending('animals')).toBe(true)
    void saved.open(saved.list()[0]!)
    expect(test.savedOpen).toHaveBeenCalledExactlyOnceWith('animals')
    await whenSettled()
    let menu = saved.menu(saved.list()[0]!)
    choose(menu, 'Save Tab Group')
    expect(test.savedSync).toHaveBeenCalledExactlyOnceWith('animals')
    await whenSettled()
    menu = saved.menu(saved.list()[0]!)
    choose(menu, 'Rename Saved Group')
    await whenSettled()
    expect(saved.renaming()).toMatchObject({
      id: 'animals',
      name: 'Animals'
    })
    saved.rename('Creatures')
    expect(test.savedRename).toHaveBeenCalledExactlyOnceWith('animals', 'Creatures')
    await whenSettled()
    expect(saved.renaming()).toBeNull()
    await whenSettled()
    test.setSavedMode(() => 'live')
    await whenSettled()
    menu = saved.menu(saved.list()[0]!)
    const save = menu.flat().find(item => item.label === 'Save Tab Group')!
    expect(save.disabled).toBe(true)
    save.onSelect!()
    expect(test.savedSync).toHaveBeenCalledTimes(1)
  })

  it('accepts one saved-group open until its pending operation settles', async () => {
    const test = fixture()
    await loaded(test)
    const saved = test.explorer.savedGroups!
    const pending = Promise.withResolvers<boolean>()
    test.savedOpen.mockReturnValueOnce(pending.promise)
    void saved.open(saved.list()[0]!)
    void saved.open(saved.list()[0]!)
    expect(test.savedOpen).toHaveBeenCalledExactlyOnceWith('animals')
    await whenSettled()
    expect(saved.updating(saved.list()[0]!)).toBe(true)
    void saved.open(saved.list()[0]!)
    expect(test.savedOpen).toHaveBeenCalledOnce()
    pending.resolve(true)
    await vi.waitFor(() => expect(saved.updating(saved.list()[0]!)).toBe(false))
    void saved.open(saved.list()[0]!)
    expect(test.savedOpen).toHaveBeenCalledTimes(2)
  })

  it.each(['reported', 'rejected'] as const)(
    'retains a saved bookmark and reports its %s removal failure',
    async failure => {
      const test = fixture()
      await loaded(test)
      const saved = test.explorer.savedGroups!
      test.savedRemove.mockImplementationOnce(async () => {
        if (failure === 'rejected') throw new Error('The project is read-only')
        test.setSavedError('The project is read-only')
        return false
      })
      const menu = saved.menu(saved.list()[0]!)
      choose(menu, 'Remove Saved Group')
      await vi.waitFor(() =>
        expect(test.toast.add).toHaveBeenCalledWith({
          title: 'Could not remove saved group',
          description: 'The project is read-only',
          color: 'error'
        })
      )
      expect(test.savedRemove).toHaveBeenCalledExactlyOnceWith('animals')
      expect(saved.list()).toEqual([expect.objectContaining({ id: 'animals', name: 'Animals' })])
      expect(saved.updating(saved.list()[0]!)).toBe(false)
    }
  )

  it('drops stale saved-group menus and rename dialogs even when the replacement reuses the group ID', async () => {
    const test = fixture()
    await loaded(test)
    const saved = test.explorer.savedGroups!
    const menu = saved.menu(saved.list()[0]!)
    choose(menu, 'Rename Saved Group')
    test.project.select(() => ({ ...test.project.projectNow() }))
    test.replaceSavedList([savedGroup('animals', 'Replacement')])
    saved.rename('Wrong project')
    choose(menu, 'Remove Saved Group')
    expect(test.savedRename).not.toHaveBeenCalled()
    expect(test.savedRemove).not.toHaveBeenCalled()
    await whenSettled() // Publish the replacement project's rows before starting its new UI gesture.
    const task = Promise.withResolvers<boolean>()
    test.savedOpen.mockImplementationOnce(() => task.promise)
    void saved.open(saved.list()[0]!)
    await whenSettled()
    expect(saved.updating(saved.list()[0]!)).toBe(true)
    test.replaceActivation()
    test.setSavedError(() => 'Replacement project error')
    task.resolve(false)
    await whenSettled()
    expect(saved.updating(saved.list()[0]!)).toBe(false)
    expect(test.toast.add).not.toHaveBeenCalled()
  })

  it('does not publish stale reveal results or keep commands live after scope disposal', async () => {
    const test = fixture()
    await loaded(test)
    const row = test.row('loose.json')
    const delayed = Promise.withResolvers<ReturnType<typeof file>[]>()
    test.list.mockImplementationOnce(() => delayed.promise)
    test.setReveal(() => ({ serial: 1, path: 'BP/one.json' }))
    await whenSettled()
    test.replaceActivation()
    delayed.resolve([file('BP/one.json')])
    await whenSettled()
    await whenSettled()
    expect(test.explorer.revealRequest()).toBeNull()
    test.scope.dispose()
    test.explorer.create('file')
    test.explorer.open(row)
    test.explorer.importFiles([new File(['x'], 'x.txt')], '')
    expect(test.fs.createFile).not.toHaveBeenCalled()
    expect(test.openFile).not.toHaveBeenCalled()
    expect(test.importFiles).not.toHaveBeenCalled()
  })
})

it('dispatches Open as Feature Group from a file menu and retires old menu callbacks', async () => {
  const test = fixture()
  await loaded(test)
  const prepared = test.explorer.menu(test.row('loose.json'), [test.row('loose.json')])
  choose(prepared, 'Open as Feature Group…')
  expect(test.featureGroups.open).toHaveBeenCalledWith('loose.json')
  const old = test.explorer.menu(test.row('loose.json'), [test.row('loose.json')])
  test.replaceActivation()
  choose(old, 'Open as Feature Group…')
  expect(test.featureGroups.open).toHaveBeenCalledOnce()
})

it.each(['loose', 'two'])('reveals the real pack directory while filtering for %s', async query => {
  const test = fixture()
  await loaded(test)
  test.explorer.filter.setQuery(query)
  await vi.waitFor(() => expect(test.explorer.filter.active()).toBe(true))
  test.explorer.revealPack('BP')
  await vi.waitFor(() => expect(test.explorer.filter.query()).toBe(''))
  await vi.waitFor(() => expect(test.explorer.rows().map(row => row.key)).toContain('BP/one.json'))
  expect(test.explorer.revealRequest()).toMatchObject({
    key: 'BP',
    focus: true,
    align: 'start'
  })
})

it('keeps the focus on a file that was asked for while the tree follows its tab', async () => {
  const test = fixture()
  await loaded(test)
  test.setActivePath(() => 'loose.json')
  test.setReveal({ serial: 1, path: 'loose.json' })
  await vi.waitFor(() => expect({ ...test.explorer.activePaths }).toEqual({ 'loose.json': true }))
  await whenSettled()
  expect(test.explorer.revealRequest()).toMatchObject({ key: 'loose.json', focus: true })
})

it('keeps the most recent reveal when a slow ancestor finishes loading', async () => {
  const test = fixture()
  await loaded(test)
  const delayed = Promise.withResolvers<ReturnType<typeof file>[]>()
  test.list.mockImplementationOnce(() => delayed.promise)
  test.setReveal({ serial: 1, path: 'BP/one.json' })
  await vi.waitFor(() => expect(test.list).toHaveBeenCalledWith('BP'))
  test.setReveal({ serial: 2, path: 'loose.json' })
  await vi.waitFor(() => expect(test.explorer.revealRequest()?.key).toBe('loose.json'))
  delayed.resolve([file('BP/one.json')])
  await vi.waitFor(() => expect(test.explorer.rows().map(row => row.key)).toContain('BP/one.json'))
  await whenSettled()
  expect(test.explorer.revealRequest()?.key).toBe('loose.json')
})

it('does not refocus a pack after the user starts another search during expansion', async () => {
  const test = fixture()
  await loaded(test)
  const delayed = Promise.withResolvers<ReturnType<typeof file>[]>()
  test.list.mockImplementationOnce(() => delayed.promise)
  test.explorer.revealPack('BP')
  await vi.waitFor(() => expect(test.list).toHaveBeenCalledWith('BP'))
  await whenSettled()
  const before = test.explorer.revealRequest()
  test.explorer.filter.setQuery('two')
  await vi.waitFor(() => expect(test.explorer.filter.active()).toBe(true))
  delayed.resolve([file('BP/two.json')])
  await new Promise(resolve => setTimeout(resolve, 0))
  await whenSettled()
  expect(test.explorer.revealRequest()).toEqual(before)
  expect(before).toMatchObject({ key: 'BP', focus: true, align: 'start' })
})

it('lists a pack only once across repeated clicks during loading', async () => {
  const test = fixture()
  await loaded(test)
  const delayed = Promise.withResolvers<ReturnType<typeof file>[]>()
  test.list.mockImplementationOnce(() => delayed.promise)
  test.explorer.revealPack('BP')
  await whenSettled()
  test.explorer.revealPack('BP')
  delayed.resolve([file('BP/one.json')])
  await vi.waitFor(() => expect(test.explorer.rows().map(row => row.key)).toContain('BP/one.json'))
  expect(test.list.mock.calls.filter(([path]) => path === 'BP')).toHaveLength(1)
})

it('remembers the filter of each project', async () => {
  const test = fixture()
  await loaded(test)
  test.explorer.filter.setQuery('two')
  await vi.waitFor(() => expect(test.explorer.filter.active()).toBe(true))
  const first = test.project.projectNow()
  test.project.select(() => ({ ...first, id: 'another' }))
  await loaded(test)
  expect(test.explorer.filter.query()).toBe('')
  test.project.select(() => first)
  await vi.waitFor(() =>
    expect(test.explorer.rows().map(row => row.key)).toEqual(['BP', 'BP/two.json'])
  )
  expect(test.explorer.filter.query()).toBe('two')
})

it('names the packs by their root folders, whatever the filter shows', async () => {
  const test = fixture()
  await loaded(test)
  const packs = test.explorer.packs()
  expect(packs).toEqual([{ path: 'BP', name: 'BP', color: 'var(--salp-pack-behavior)' }])
  test.explorer.filter.setQuery('loose')
  await vi.waitFor(() => expect(test.explorer.filter.active()).toBe(true))
  expect(test.explorer.packs()).toBe(packs)
})

it('follows a folder moved outside the Explorer', async () => {
  const test = fixture()
  await loaded(test)
  test.explorer.setFocused('BP/one.json')
  test.explorer.setSelection(['BP/one.json', 'loose.json'])
  await whenSettled()
  test.moved(new WorkspaceMove('BP', 'Pack'))
  await whenSettled()
  expect(test.explorer.focused()).toBe('Pack/one.json')
  expect(test.explorer.selection()).toEqual(['Pack/one.json', 'loose.json'])
})
