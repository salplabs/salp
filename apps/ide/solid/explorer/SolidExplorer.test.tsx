import { fireEvent, render, within } from '@solidjs/testing-library'
import { createSignal, flush, OBSERVE, type Setter } from 'solid-js'
import { webcrypto } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'

/** ui-sdk links rows, and the tree hands focus to its row, a microtask later. */
async function settled() {
  flush()
  await Promise.resolve()
  flush()
  await Promise.resolve()
  flush()
}
/** The dialogs load once the tree has painted. */
async function dialogsLoaded() {
  await import('./ExplorerDialogs')
  await new Promise(resolve => requestAnimationFrame(resolve))
  await new Promise(resolve => setTimeout(resolve))
  await settled()
}
import { SolidSidebarProvider } from '../sidebar/SidebarContext'
import { SolidExplorer } from './SolidExplorer'
import type { MenuItem } from '@salplabs/ui'
import type { Explorer, ExplorerEntryRow } from '../runtime/explorer'

import { createHandleFileSystem } from '../../../../packages/ide-runtime/src/handleFs'
import {
  directory,
  file,
  testRoot
} from '../../../../packages/ide-runtime/src/test/handleFsFixture'
import {
  listProjectTrash,
  trashProjectPath
} from '../../../../packages/ide-runtime/src/projectTrash'
import { useExplorerCommands } from '../../app/components/sidebar/views/explorer/useExplorerCommands'
import type { useExplorerTree } from '../../app/components/sidebar/views/explorer/useExplorerTree'
import type {
  FeatureDuplicateRequest,
  SidebarFeatureDuplicate,
  SidebarFeatureGroups,
  SidebarHost,
  SidebarProjectOperation,
  SidebarVanillaImportSnapshot
} from '../../app/shared/sidebarHost'
import type { SavedTabGroup } from '../../app/workbench/editor/savedTabGroups'
import { createExplorerClipboardStore } from '../../app/utils/explorerClipboard'
import { latePart } from '../../test/latePart'
import { testExplorer, type ExplorerValues } from '../../test/explorer'

function fileRow(index: number): ExplorerEntryRow {
  const name = `file-${String(index).padStart(4, '0')}.json`
  return {
    type: 'entry',
    key: name,
    path: name,
    name,
    kind: 'file',
    depth: 0,
    expanded: false,
    loading: false
  }
}
type TestState = ExplorerValues & {
  /** What the services behind the dialogs show. */
  features?: ReturnType<SidebarFeatureGroups['snapshot']>
  vanilla?: SidebarVanillaImportSnapshot
  duplicate?: {
    request: FeatureDuplicateRequest
    original: ReturnType<SidebarFeatureDuplicate['original']>
    error?: string
  }
}
function initialState(count = 5): TestState & { rows: ExplorerEntryRow[] } {
  return { rows: Array.from({ length: count }, (_, index) => fileRow(index)) }
}
function commands() {
  return {
    setOwnsEdit: vi.fn(),
    open: vi.fn(),
    rename: vi.fn(),
    expand: vi.fn(),
    revealPack: vi.fn(),
    collapse: vi.fn(),
    create: vi.fn(),
    refresh: vi.fn(),
    collapseAll: vi.fn(),
    keydown: vi.fn(),
    menu: vi.fn((): MenuItem[][] => [[{ id: 'rename', label: 'Rename…', iconName: 'pencil' }]]),
    startDrag: vi.fn((row: ExplorerEntryRow) => ({
      path: row.path,
      entryKind: row.kind,
      paths: [row.path]
    })),
    endDrag: vi.fn(),
    dropInto: vi.fn(),
    importFiles: vi.fn(),
    filter: { setQuery: vi.fn() },
    input: { setValue: vi.fn(), commit: vi.fn(), cancel: vi.fn() },
    deletion: { close: vi.fn(), setConnected: vi.fn(), confirm: vi.fn() },
    trash: {
      setOpen: vi.fn(),
      refresh: vi.fn(),
      restore: vi.fn(),
      purge: vi.fn(),
      empty: vi.fn()
    },
    openEditors: { open: vi.fn(), close: vi.fn(), closeAll: vi.fn(), menu: vi.fn(() => []) },
    savedGroups: {
      open: vi.fn(),
      rename: vi.fn(),
      cancelRename: vi.fn(),
      hasPending: () => false,
      updating: () => false
    },
    featureGroups: { choose: vi.fn(), close: vi.fn() },
    vanillaImport: {
      close: vi.fn(),
      requestPacks: vi.fn(),
      select: vi.fn(),
      back: vi.fn(),
      setOverwrite: vi.fn(),
      confirm: vi.fn()
    },
    duplicateFeature: { close: vi.fn(), create: vi.fn() }
  }
}
function setup(value: TestState) {
  let setState!: Setter<TestState>
  const actions = commands()
  const { featureGroups, vanillaImport, duplicateFeature, ...rest } = actions
  const result = render(() => {
    const [state, changeState] = createSignal(value)
    setState = changeState
    const services = {
      featureGroups: value.features && { ...featureGroups, snapshot: () => state().features },
      vanillaImport:
        value.vanilla && latePart({ ...vanillaImport, snapshot: () => state().vanilla }),
      duplicateFeature: value.duplicate && {
        ...duplicateFeature,
        request: () => state().duplicate?.request,
        original: () => state().duplicate?.original,
        error: () => state().duplicate?.error ?? null,
        isOpen: () => true,
        busy: () => false
      }
    }
    const explorer = testExplorer(() => ({ ...services, ...state() }), rest as object)
    return (
      <SolidSidebarProvider request={null}>
        <SolidExplorer explorer={explorer} />
      </SolidSidebarProvider>
    )
  })
  flush()
  return { ...result, actions, setState }
}
function savedGroups(renaming: SavedTabGroup | null = null): ExplorerValues['savedGroups'] {
  const group = {
    id: 'saved-group',
    name: 'Saved workspace',
    members: [{ memberPath: 'BP/one.json' }, { memberPath: 'RP/two.json' }]
  } as SavedTabGroup
  return { list: [group], loading: false, error: null, renaming, focused: null, selection: [] }
}
/** The row of a file, as the commands get it. */
const rowOf = (key: string) => expect.objectContaining({ key })
/** Presses `source` and releases over `target`; jsdom has no layout, so `target` is under the pointer. */
async function pointerDrag(source: Element, target: Element) {
  const at = { clientX: 40, clientY: 10, pointerId: 1, button: 0, buttons: 1, isPrimary: true }
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
  const fromPoint = vi.spyOn(document, 'elementFromPoint').mockReturnValue(target)
  try {
    source.dispatchEvent(
      new PointerEvent('pointerdown', { ...at, clientX: 5, bubbles: true, cancelable: true })
    )
    document.dispatchEvent(new PointerEvent('pointermove', { ...at, bubbles: true }))
    await frame()
    await frame()
    flush()
    document.dispatchEvent(new PointerEvent('pointerup', { ...at, buttons: 0, bubbles: true }))
    await frame()
    flush()
  } finally {
    fromPoint.mockRestore()
  }
}
function dataDrag(target: Element, type: string, transfer: Partial<DataTransfer>) {
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'dataTransfer', { value: transfer })
  target.dispatchEvent(event)
  return event
}

beforeEach(() => localStorage.clear())
afterEach(() => vi.unstubAllGlobals())

describe('native Solid Explorer', () => {
  it('shows persistent Trash entries, explicit restore paths and a separate permanent-delete confirmation', async () => {
    const state = initialState()
    state.trash = {
      open: true,
      entries: [
        {
          id: 'retained-id',
          path: 'BP/old.json',
          kind: 'file',
          deletedAt: '2026-10-28T12:00:00Z',
          state: 'deleted'
        }
      ],
      error: null,
      retentionDays: 0
    }
    const view = setup(state)
    await dialogsLoaded()
    const dialog = within(within(document.body).getByRole('dialog', { name: 'Project Trash' }))
    fireEvent.click(dialog.getByRole('button', { name: 'Restore BP/old.json to another path' }))
    flush()
    fireEvent.input(dialog.getByRole('textbox', { name: 'Restore path for BP/old.json' }), {
      target: { value: 'BP/restored.json' }
    })
    flush()
    fireEvent.click(dialog.getByRole('button', { name: 'Restore here', exact: true }))
    expect(view.actions.trash.restore).toHaveBeenCalledWith('retained-id', 'BP/restored.json')
    fireEvent.click(dialog.getByRole('button', { name: 'Restore BP/old.json to another path' }))
    flush()
    expect(dialog.queryByRole('textbox', { name: 'Restore path for BP/old.json' })).toBeNull()
    fireEvent.click(dialog.getByRole('button', { name: 'Restore BP/old.json' }))
    expect(view.actions.trash.restore).toHaveBeenLastCalledWith('retained-id', 'BP/old.json')
    fireEvent.click(dialog.getByRole('button', { name: 'Delete BP/old.json permanently' }))
    expect(view.actions.trash.purge).not.toHaveBeenCalled()
    flush()
    fireEvent.click(
      within(document.body).getByRole('button', { name: 'Delete permanently', exact: true })
    )
    expect(view.actions.trash.purge).toHaveBeenCalledWith('retained-id')
  })
  it('runs delete, reopen, collision review, alternate restore and permanent-delete cancellation through the mounted dialog', async () => {
    vi.stubGlobal('crypto', webcrypto)
    const root = testRoot(
      directory({
        BP: directory({ old: directory({ 'saved.json': file('saved'), empty: directory() }) })
      })
    )
    let fs = createHandleFileSystem(root)
    await fs.writeBytes('BP/old/image.bin', Uint8Array.from([0, 255, 128]))
    const publish = vi.fn(async (_mutation: unknown) => {})
    const mount = () => {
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
        refreshDirectories: vi.fn(async () => {}),
        siblingNames: () => []
      } as unknown as ReturnType<typeof useExplorerTree>
      let active = true
      const host = {
        get fs() {
          return fs
        },
        projectKey: 'trash-workflow-qa',
        openEditors: [],
        captureProjectOperation(): SidebarProjectOperation {
          const isCurrent = () => active
          const assertCurrent = () => {
            if (!active) throw new Error('Retired test project')
          }
          return {
            fs,
            isCurrent,
            assertCurrent,
            async run(work) {
              assertCurrent()
              const result = await work()
              assertCurrent()
              return result
            },
            async runWrite(work) {
              assertCurrent()
              return work()
            }
          }
        },
        applyMutation: async (change: Parameters<SidebarHost['applyMutation']>[0]) => {
          if (change.kind === 'delete')
            await trashProjectPath(fs, change.path, { isCurrent: change.isCurrent })
          else await publish(change)
        },
        withFileGuard: async (_paths: readonly string[], work: () => unknown) => {
          await work()
          return true
        }
      } as unknown as SidebarHost
      let actions!: ReturnType<typeof useExplorerCommands>
      const view = render(() => {
        actions = useExplorerCommands({
          host,
          tree,
          toast: { add: vi.fn() },
          reveal: vi.fn(),
          clipboardStore: createExplorerClipboardStore()
        })
        const explorer = testExplorer(
          () => ({
            ...initialState(),
            pending: actions.pending(),
            deletion: { dialog: actions.deleteDialog() },
            trash: {
              open: actions.trashOpen(),
              entries: actions.trashEntries(),
              error: actions.trashError(),
              retentionDays: 0
            }
          }),
          {
            deletion: {
              close: actions.closeDelete,
              setConnected: actions.setDeleteConnected,
              confirm: () => void actions.confirmDelete()
            },
            trash: {
              setOpen: actions.setTrashOpen,
              refresh: () => void actions.refreshTrash(),
              restore: (id, path) => void actions.restoreTrash(id, path),
              purge: id => void actions.purgeTrash(id)
            }
          }
        )
        return (
          <SolidSidebarProvider request={null}>
            <SolidExplorer explorer={explorer} />
          </SolidSidebarProvider>
        )
      })
      return {
        actions,
        close: () => {
          active = false
          view.unmount()
        }
      }
    }
    let view = mount()
    await dialogsLoaded()
    view.actions.requestDelete([{ path: 'BP/old', name: 'old', kind: 'directory' }])
    flush()
    fireEvent.click(
      within(
        within(document.body).getByRole('dialog', { name: 'Move to Project Trash?' })
      ).getByRole('button', { name: 'Move 1 item', exact: true })
    )
    await vi.waitFor(async () => expect(await fs.exists('BP/old')).toBe(false))
    await vi.waitFor(() => expect(within(document.body).queryByRole('dialog')).toBeNull())
    view.close()
    fs = createHandleFileSystem(root)
    view = mount()
    fireEvent.click(within(document.body).getByRole('button', { name: 'Project Trash' }))
    const dialog = within(
      await within(document.body).findByRole('dialog', { name: 'Project Trash' })
    )
    await dialog.findByRole('button', { name: 'Restore BP/old', exact: true })
    await fs.createDirectory('BP/old')
    await fs.writeText('BP/old/newer.json', 'newer')
    fireEvent.click(dialog.getByRole('button', { name: 'Restore BP/old', exact: true }))
    await vi.waitFor(() => expect(dialog.getByRole('alert').textContent).toContain('occupied'))
    expect(await fs.readText('BP/old/newer.json')).toBe('newer')
    expect((await listProjectTrash(fs)).entries).toHaveLength(1)
    fireEvent.click(dialog.getByRole('button', { name: 'Restore BP/old to another path' }))
    flush()
    fireEvent.input(dialog.getByRole('textbox', { name: 'Restore path for BP/old' }), {
      target: { value: 'recovered/nested/old' }
    })
    flush()
    fireEvent.click(dialog.getByRole('button', { name: 'Restore here', exact: true }))
    await vi.waitFor(() => expect(dialog.getByText('Project Trash is empty')).toBeTruthy())
    expect(await fs.readText('recovered/nested/old/saved.json')).toBe('saved')
    expect([...(await fs.readBytes('recovered/nested/old/image.bin'))]).toEqual([0, 255, 128])
    expect(await fs.exists('recovered/nested/old/empty')).toBe(true)
    expect(publish).toHaveBeenCalledWith({ kind: 'rescan', path: 'recovered/nested/old' })
    expect(await fs.readText('BP/old/newer.json')).toBe('newer')
    await trashProjectPath(fs, 'recovered/nested/old')
    fireEvent.click(dialog.getByRole('button', { name: 'Refresh Trash', exact: true }))
    await dialog.findByRole('button', { name: 'Restore recovered/nested/old', exact: true })
    fireEvent.click(dialog.getByRole('button', { name: 'Delete recovered/nested/old permanently' }))
    flush()
    const confirm = within(
      within(document.body).getByRole('dialog', { name: 'Delete permanently?' })
    )
    fireEvent.click(confirm.getByRole('button', { name: 'Cancel', exact: true }))
    expect((await listProjectTrash(fs)).entries).toHaveLength(1)
    view.close()
  })
  it('dims ignored names while preserving status colors and whole-row cut feedback', async () => {
    const state = initialState()
    state.rows[0] = { ...fileRow(0), kind: 'directory', ignored: true }
    for (const index of [1, 2, 3]) state.rows[index] = { ...fileRow(index), ignored: true }
    state.decorations = {
      unsavedPaths: {},
      agentPaths: {},
      cut: new Set(['file-0004.json']),
      problems: new Map([['file-0002.json', { severity: 1 as const, count: 1 }]]),
      git: {
        files: new Map([['file-0003.json', { tone: 'added', letter: 'A', tooltip: 'Added' }]]),
        directories: new Map(),
        untrackedRoots: []
      },
      unused: new Map()
    }
    const view = setup(state)
    await settled()
    const label = (index: number) => view.getByText(fileRow(index).name)
    const tone = (index: number) => label(index).style.getPropertyValue('--tree-label-tone')
    const row = (index: number) => label(index).closest('[data-slot="row"]')!
    expect(tone(0)).toBe('var(--salp-text-dimmed)')
    expect(tone(1)).toBe('var(--salp-text-dimmed)')
    expect(tone(2)).toBe('var(--salp-danger)')
    expect(tone(3)).toBe('var(--salp-success)')
    for (const index of [0, 1, 2, 3]) {
      expect(row(index).hasAttribute('data-dimmed')).toBe(false)
      expect(row(index).hasAttribute('data-disabled')).toBe(false)
      expect(row(index).getAttribute('aria-description')).toContain('Ignored by .gitignore')
    }
    expect(row(4).hasAttribute('data-dimmed')).toBe(true)
    view.unmount()
  })

  it('virtualizes all results and retains the active row, scroll and DOM through icon and snapshot updates', async () => {
    const view = setup(initialState(1000))
    await settled()
    const tree = view.getByRole('tree', { name: 'Project files' })
    expect(within(tree).getAllByRole('treeitem').length).toBeLessThan(40)
    expect(view.getByText('file-0000.json')).toBeDefined()
    tree.focus()
    await settled()
    fireEvent.keyDown(document.activeElement!, { key: 'End' })
    await settled()
    const active = document.activeElement as HTMLElement
    expect(active.textContent).toContain('file-0999.json')
    const scroll = tree.scrollTop
    view.setState(previous => ({
      ...previous,
      rows: previous.rows!.map(row => ({ ...row })),
      icons: { 'file-0999.json': { icon: 'mdi-code-json', color: '#f59e0b' } }
    }))
    await settled()
    expect(document.activeElement).toBe(active)
    expect(tree.scrollTop).toBe(scroll)
    fireEvent.keyDown(active, { key: 'Enter', altKey: true })
    expect(view.actions.open).toHaveBeenCalledWith(rowOf('file-0999.json'), {
      pinned: true,
      side: true,
      repeat: false
    })
  })

  it('keeps Edit commands on the tree while a menu is open and releases them elsewhere', async () => {
    const view = setup(initialState())
    await settled()
    const owns = view.actions.setOwnsEdit
    view.getByRole('tree', { name: 'Project files' }).focus()
    await settled()
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' })
    await settled()
    expect(owns).toHaveBeenLastCalledWith(true)
    const menu = document.createElement('div')
    menu.setAttribute('role', 'menu')
    menu.tabIndex = -1
    const otherTrigger = document.createElement('button')
    otherTrigger.setAttribute('aria-haspopup', 'menu')
    document.body.append(menu, otherTrigger)
    try {
      menu.focus()
      await settled()
      expect(owns).toHaveBeenLastCalledWith(true)
      otherTrigger.focus()
      await settled()
      expect(owns).toHaveBeenLastCalledWith(false)
      view.getByRole('tree', { name: 'Project files' }).focus()
      await settled()
      expect(owns).toHaveBeenLastCalledWith(true)
      view.getByLabelText('Filter files').focus()
      await settled()
      expect(owns).toHaveBeenLastCalledWith(false)
    } finally {
      menu.remove()
      otherTrigger.remove()
    }
  })

  it('renames the focused entry with Enter on Apple platforms and opens it with ⌘↓', async () => {
    const platform = vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel')
    try {
      const view = setup(initialState())
      await settled()
      view.getByRole('tree', { name: 'Project files' }).focus()
      await settled()
      fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' })
      await settled()
      fireEvent.keyDown(document.activeElement!, { key: 'Enter' })
      expect(view.actions.rename).toHaveBeenCalledWith(rowOf('file-0001.json'))
      expect(view.actions.open).not.toHaveBeenCalled()
      fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown', metaKey: true })
      expect(view.actions.open).toHaveBeenCalledWith(rowOf('file-0001.json'), {
        pinned: true,
        side: false,
        repeat: false
      })
    } finally {
      platform.mockRestore()
    }
  })

  it('renames the focused entry with F2 and opens it with Enter elsewhere', async () => {
    const platform = vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32')
    try {
      const view = setup(initialState())
      await settled()
      view.getByRole('tree', { name: 'Project files' }).focus()
      await settled()
      fireEvent.keyDown(document.activeElement!, { key: 'F2' })
      expect(view.actions.rename).toHaveBeenCalledWith(rowOf('file-0000.json'))
      fireEvent.keyDown(document.activeElement!, { key: 'Enter' })
      expect(view.actions.rename).toHaveBeenCalledTimes(1)
      expect(view.actions.open).toHaveBeenCalledWith(rowOf('file-0000.json'), {
        pinned: true,
        side: false,
        repeat: false
      })
    } finally {
      platform.mockRestore()
    }
  })

  it('keeps an inline rename input focused when unrelated file appearances arrive', () => {
    const state = initialState()
    state.input = {
      creating: null,
      renaming: 'file-0000.json',
      value: 'file-0000.json',
      message: null
    }
    const view = setup(state)
    const input = view.getByRole('textbox', { name: 'Rename' }) as HTMLInputElement
    expect(document.activeElement).toBe(input)
    expect(input.selectionEnd).toBe(9)
    view.setState(previous => ({
      ...previous,
      rows: previous.rows!.map(row => ({ ...row })),
      icons: { 'file-0001.json': { icon: 'file-code' } }
    }))
    flush()
    expect(view.getByRole('textbox', { name: 'Rename' })).toBe(input)
    expect(document.activeElement).toBe(input)
    fireEvent.input(input, { target: { value: 'renamed.json' } })
    expect(view.actions.input.setValue).toHaveBeenCalledWith('renamed.json')
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(view.actions.input.commit).toHaveBeenCalledTimes(1)
    expect(view.actions.keydown).not.toHaveBeenCalled()
  })

  it('expands a collapsed Files section when an inline create input starts', () => {
    const view = setup(initialState())
    const toggle = view.getByRole('button', { name: 'Files' })
    fireEvent.click(toggle)
    flush()
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    view.setState(previous => ({
      ...previous,
      input: { creating: { parent: '', kind: 'file' }, renaming: null, value: '', message: null }
    }))
    flush()
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
  })

  it('opens row action menus with the correct selection and preserves filter keyboard focus', async () => {
    const view = setup(initialState())
    const onSelect = vi.fn()
    view.actions.menu.mockReturnValue([[{ id: 'rename', label: 'Rename…', onSelect }]])
    const filter = view.getByRole('textbox', { name: 'Filter files' })
    fireEvent.input(filter, { target: { value: 'file' } })
    expect(view.actions.filter.setQuery).toHaveBeenCalledWith('file')
    fireEvent.keyDown(filter, { key: 'ArrowDown' })
    await settled()
    const tree = view.getByRole('tree', { name: 'Project files' })
    expect(tree.contains(document.activeElement)).toBe(true)
    fireEvent.click(await view.findByRole('button', { name: 'Actions for file-0000.json' }))
    flush()
    expect(view.actions.menu).toHaveBeenCalledWith(rowOf('file-0000.json'), [
      rowOf('file-0000.json')
    ])
    const item = await within(document.body).findByRole('menuitem', { name: 'Rename…' })
    fireEvent.click(item)
    flush()
    await vi.waitFor(() => expect(onSelect).toHaveBeenCalled())
  })

  it('keeps file, folder, open-editor and saved-group rows free of tooltips while explaining icon actions', () => {
    vi.useFakeTimers()
    const state = initialState(2)
    state.rows[1] = {
      ...fileRow(1),
      key: 'BP/entities',
      path: 'BP/entities',
      name: 'entities',
      kind: 'directory'
    }
    state.decorations = {
      unsavedPaths: {},
      agentPaths: { 'BP/entities': true },
      cut: null,
      problems: new Map(),
      git: { files: new Map(), directories: new Map(), untrackedRoots: [] },
      unused: undefined
    }
    state.openEditors = {
      any: true,
      dirtyCount: 1,
      focused: null,
      selection: [],
      rows: [
        {
          type: 'editor',
          key: 'group:tab',
          groupId: 'group',
          groupIndex: 0,
          tabId: 'tab',
          title: 'Open document',
          path: 'BP/open.json',
          kind: 'code',
          preview: false,
          dirty: true,
          active: true,
          grouped: false
        }
      ]
    }
    state.savedGroups = savedGroups()
    const view = setup(state)
    try {
      fireEvent.click(view.getByRole('button', { name: /^Open Editors/ }))
      fireEvent.click(view.getByRole('button', { name: /^Saved Groups/ }))
      flush()
      const names = ['file-0000.json', 'entities', 'Open document', 'Saved workspace']
      for (const name of names) {
        const row = view.getByText(name).closest<HTMLElement>('[data-slot="row"]')!
        expect(row).toBeTruthy()
        expect(row.closest('[role="treeitem"]')?.querySelector('[title]')).toBeNull()
        fireEvent.pointerOver(row.parentElement!, { pointerType: 'mouse' })
        fireEvent.pointerOver(row, { pointerType: 'mouse' })
        vi.advanceTimersByTime(500)
        flush()
        expect(within(document.body).queryByRole('tooltip')).toBeNull()
        fireEvent.pointerOver(document.body, { pointerType: 'mouse', clientX: 900 })
        fireEvent.pointerOver(document.body, { pointerType: 'mouse', clientX: 900 })
      }
      const folder = view.getByText('entities').closest('[data-slot="row"]')!
      expect(folder.getAttribute('aria-description')).toBe(
        'BP/entities • Contains agent changes to review'
      )
      const open = view.getByText('Open document').closest('[data-slot="row"]')!
      expect(open.getAttribute('aria-description')).toBe('BP/open.json')
      expect(view.getByLabelText('Unsaved changes')).toBeDefined()
      const action = view.getByRole('button', { name: 'Actions for file-0000.json' })
      action.focus()
      flush()
      const tooltip = within(document.body).getByRole('tooltip')
      expect(tooltip.textContent).toBe('Actions for file-0000.json')
      expect(action.getAttribute('aria-describedby')).toBe(tooltip.id)
      expect(view.actions.menu).not.toHaveBeenCalled()
    } finally {
      view.unmount()
      vi.useRealTimers()
    }
  })

  it('moves internal selections before ending the drag owner and imports external files', async () => {
    const view = setup(initialState())
    const row = view.getByText('file-0000.json').closest('[data-sidebar-row]')!
    await pointerDrag(view.getByText('file-0000.json'), row)
    expect(view.actions.dropInto).toHaveBeenCalledWith('')
    const moveOrder = view.actions.dropInto.mock.invocationCallOrder[0]!
    const endOrder = view.actions.endDrag.mock.invocationCallOrder.at(-1)!
    expect(moveOrder).toBeLessThan(endOrder)
    const file = new File(['{}'], 'external.json')
    const external = { types: ['Files'], files: [file], dropEffect: 'copy' }
    dataDrag(row, 'dragover', external)
    flush()
    const drop = dataDrag(row, 'drop', external)
    flush()
    expect(drop.defaultPrevented).toBe(true)
    expect(view.actions.importFiles).toHaveBeenCalledWith([file], '')
  })

  it('highlights only the hovered folder and drops on empty space at the project root', () => {
    const state = initialState()
    state.rows.push(
      { ...fileRow(6), key: 'BP', path: 'BP', name: 'BP', kind: 'directory', expanded: true },
      {
        ...fileRow(7),
        key: 'BP/entities',
        path: 'BP/entities',
        name: 'entities',
        kind: 'directory',
        expanded: false
      }
    )
    const view = setup(state)
    const folder = view.getByText('BP').closest('[data-sidebar-row]')!
    const child = view.getByText('entities').closest('[data-sidebar-row]')!
    const file = new File(['{}'], 'external.json')
    const external = { types: ['Files'], files: [file], dropEffect: 'copy' }
    dataDrag(folder, 'dragover', external)
    flush()
    const marked = (element: Element) =>
      !!(element.matches('[data-drop-target]') || element.querySelector('[data-drop-target]'))
    expect(marked(folder)).toBe(true)
    expect(marked(child)).toBe(false)
    const zone = document.querySelector('[data-salp-drop-zone="explorer"]')!
    dataDrag(zone, 'drop', external)
    expect(view.actions.importFiles).toHaveBeenLastCalledWith([file], '')
    view.unmount()
  })

  it('keeps folder drop admission current before hover presentation settles', async () => {
    const state = initialState()
    state.rows.push({
      ...fileRow(5),
      key: 'BP',
      path: 'BP',
      name: 'BP',
      kind: 'directory',
      expanded: true
    })
    const view = setup(state)
    const folder = view.getByText('BP').closest('[data-sidebar-row]')!
    const file = new File(['{}'], 'external.json')
    const external = { types: ['Files'], files: [file], dropEffect: 'copy' }
    dataDrag(folder, 'dragover', external)
    dataDrag(folder, 'drop', external)
    expect(view.actions.importFiles).toHaveBeenCalledWith([file], 'BP')
    flush()

    await pointerDrag(view.getByText('file-0000.json'), folder)
    expect(view.actions.dropInto).toHaveBeenCalledWith('BP')
    view.unmount()
  })

  it('renders native delete confirmation and submits saved group names with current input', async () => {
    const state = initialState()
    state.icons = { 'RP/texture.png': { icon: 'i-lucide-image', color: '#ff8800' } }
    const deletion = {
      open: true,
      loading: false,
      pending: false,
      error: null,
      selectedConnectedPaths: new Set<string>(),
      targets: [{ path: 'file-0000.json', name: 'file-0000.json', kind: 'file' }],
      connected: [
        { path: 'RP/model.geo.json', name: 'model.geo.json', kind: 'file' },
        { path: 'RP/texture.png', name: 'texture.png', kind: 'file' }
      ]
    } satisfies ReturnType<Explorer['deletion']['dialog']>
    state.deletion = { dialog: deletion }
    const view = setup(state)
    await dialogsLoaded()
    const dialog = within(document.body).getByRole('dialog', { name: 'Move to Project Trash?' })
    fireEvent.click(
      within(dialog).getByRole('button', { name: 'Connected files, 0 of 2 selected' })
    )
    flush()
    const selectAll = within(dialog).getByRole('checkbox', { name: 'Select all' })
    const texture = within(dialog).getByRole('checkbox', { name: 'RP/texture.png' })
    const glyph = texture.closest('li')?.querySelector<HTMLElement>('[data-icon="image"]')
    expect(glyph?.style.color).toBe('rgb(255, 136, 0)')
    expect(selectAll.getAttribute('aria-checked')).toBe('false')
    expect(texture.getAttribute('aria-checked')).toBe('false')
    fireEvent.click(texture)
    expect(view.actions.deletion.setConnected).toHaveBeenCalledWith(true, 'RP/texture.png')
    view.setState(previous => ({
      ...previous,
      deletion: {
        dialog: { ...deletion, selectedConnectedPaths: new Set(['RP/texture.png']) }
      }
    }))
    flush()
    expect(selectAll.getAttribute('aria-checked')).toBe('mixed')
    expect(texture.getAttribute('aria-checked')).toBe('true')
    expect(within(dialog).getByRole('button', { name: 'Move 2 items' })).toBeTruthy()
    fireEvent.click(selectAll)
    expect(view.actions.deletion.setConnected).toHaveBeenLastCalledWith(true)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move 2 items' }))
    expect(view.actions.deletion.confirm).toHaveBeenCalledTimes(1)
    view.setState(previous => ({
      ...previous,
      deletion: undefined,
      savedGroups: savedGroups({ id: 'saved-one', name: 'Saved group' } as SavedTabGroup)
    }))
    flush()
    const name = within(document.body).getByRole('textbox', { name: 'Name' })
    fireEvent.input(name, { target: { value: '  Updated group  ' } })
    flush()
    fireEvent.submit(name.closest('form')!)
    expect(view.actions.savedGroups.rename).toHaveBeenCalledWith('Updated group')
  })

  it('keeps the page, filter and selection when connected files are collapsed', async () => {
    const state = initialState()
    const files = Array.from({ length: 137 }, (_, index) => ({
      path: `RP/models/nested/connected-${index}.json`,
      name: `connected-${index}.json`,
      kind: 'file' as const
    }))
    const deletion = {
      open: true,
      loading: false,
      pending: false,
      error: null,
      targets: [{ path: 'BP/seed.json', name: 'seed.json', kind: 'file' }],
      connected: files,
      selectedConnectedPaths: new Set([files[0]!.path])
    } satisfies ReturnType<Explorer['deletion']['dialog']>
    state.deletion = { dialog: deletion }
    const view = setup(state)
    await dialogsLoaded()
    const dialog = within(
      within(document.body).getByRole('dialog', { name: 'Move to Project Trash?' })
    )
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(dialog.getByRole('button', { name: 'Cancel' }))
    )
    const disclosure = dialog.getByRole('button', { name: 'Connected files, 1 of 137 selected' })
    expect(disclosure.getAttribute('aria-expanded')).toBe('false')
    expect(dialog.queryByRole('searchbox')).toBeNull()
    fireEvent.click(disclosure)
    flush()
    const options = within(dialog.getByRole('list', { name: 'Connected file options' }))
    expect(options.getAllByRole('checkbox')).toHaveLength(8)
    const filter = dialog.getByRole<HTMLInputElement>('searchbox', {
      name: 'Filter connected files'
    })
    fireEvent.input(filter, { target: { value: 'nested/' } })
    flush()
    fireEvent.click(dialog.getByRole('button', { name: 'Next' }))
    flush()
    expect(options.getByRole('checkbox', { name: files[8]!.path })).toBeTruthy()
    expect(disclosure.getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(disclosure)
    flush()
    expect(disclosure.getAttribute('aria-expanded')).toBe('false')
    expect(dialog.queryByRole('searchbox')).toBeNull()
    expect(dialog.getByRole('button', { name: 'Move 2 items' })).toBeTruthy()
    fireEvent.click(disclosure)
    flush()
    expect(disclosure.getAttribute('aria-expanded')).toBe('true')
    expect(dialog.getByRole('searchbox', { name: 'Filter connected files' })).toBe(filter)
    expect(filter.value).toBe('nested/')
    expect(options.getByRole('checkbox', { name: files[8]!.path })).toBeTruthy()
    fireEvent.input(filter, { target: { value: 'missing' } })
    flush()
    expect(dialog.getByText('No connected files match your filter.')).toBeTruthy()
    fireEvent.input(filter, { target: { value: 'connected-136.json' } })
    flush()
    expect(dialog.getByRole('checkbox', { name: files[136]!.path })).toBeTruthy()
    expect(dialog.getByText('1 of 137 selected')).toBeTruthy()
    expect(dialog.getByRole('button', { name: 'Move 2 items' })).toBeTruthy()
    fireEvent.click(dialog.getByRole('checkbox', { name: 'Select all connected files' }))
    expect(view.actions.deletion.setConnected).toHaveBeenCalledWith(true)
    view.unmount()
  })
})

describe('Explorer session selection and editor groups', () => {
  it('forwards native multiselection', async () => {
    const view = setup(initialState())
    await settled()
    const tree = view.getByRole('tree', { name: 'Project files' })
    tree.focus()
    await settled()
    expect((document.activeElement as HTMLElement).dataset.treeKey).toBe('file-0000.json')
    fireEvent.keyDown(document.activeElement!, { key: ' ', ctrlKey: true })
    await settled()
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown', shiftKey: true })
    await settled()
    fireEvent.keyDown(document.activeElement!, { key: 'Delete' })
    expect(view.actions.keydown).toHaveBeenLastCalledWith(
      expect.any(KeyboardEvent),
      rowOf('file-0001.json'),
      [rowOf('file-0000.json'), rowOf('file-0001.json')]
    )
  })

  it('activates open editors, closes all of them and opens saved groups', () => {
    const state = initialState()
    state.openEditors = {
      any: true,
      dirtyCount: 1,
      focused: null,
      selection: [],
      rows: [
        {
          type: 'editor',
          key: 'group:tab',
          groupId: 'group',
          groupIndex: 0,
          tabId: 'tab',
          title: 'Open document',
          path: 'open.json',
          kind: 'code',
          preview: false,
          dirty: true,
          active: true,
          grouped: false
        }
      ]
    }
    state.savedGroups = savedGroups()
    const view = setup(state)
    fireEvent.click(view.getByRole('button', { name: /^Open Editors/ }))
    fireEvent.click(view.getByRole('button', { name: /^Saved Groups/ }))
    flush()
    fireEvent.click(view.getByText('Open document'))
    expect(view.actions.openEditors.open).toHaveBeenCalledWith(rowOf('group:tab'))
    fireEvent.click(view.getByRole('button', { name: 'Close All Editors' }))
    expect(view.actions.openEditors.closeAll).toHaveBeenCalledOnce()
    fireEvent.click(view.getByText('Saved workspace'))
    expect(view.actions.savedGroups.open).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'saved-group' })
    )
  })
})

describe('Explorer Solid v2 boundaries', () => {
  it('mounts and applies reveal requests without untracked reactive reads', async () => {
    const capture = OBSERVE!.diagnostics.capture()
    try {
      const state = initialState(100)
      state.revealRequest = { key: 'file-0080.json', focus: true, align: 'center' }
      const view = setup(state)
      await settled()
      view.getByRole('tree', { name: 'Project files' })
      expect(document.activeElement?.textContent).toContain('file-0080.json')
      view.setState(previous => ({
        ...previous,
        revealRequest: { key: 'file-0005.json', focus: true, align: 'auto' }
      }))
      await settled()
      expect(document.activeElement?.textContent).toContain('file-0005.json')
      expect(
        capture.events.filter(
          event =>
            event.code === 'STRICT_READ_UNTRACKED' || event.code === 'REACTIVE_WRITE_IN_OWNED_SCOPE'
        )
      ).toEqual([])
    } finally {
      capture.stop()
    }
  })
})

describe('Explorer create input lifecycle', () => {
  it('creates, validates and commits a newly mounted inline input without effect-phase primitive creation', () => {
    const capture = OBSERVE!.diagnostics.capture()
    try {
      const view = setup(initialState())
      vi.mocked(view.actions.create).mockImplementation(() => {
        view.setState(previous => ({
          ...previous,
          rows: [
            { type: 'input', key: '\u0000create', parent: '', kind: 'file', depth: 0 },
            ...previous.rows!
          ],
          input: {
            creating: { parent: '', kind: 'file' },
            renaming: null,
            value: '',
            message: null
          }
        }))
      })
      vi.mocked(view.actions.input.setValue).mockImplementation(value => {
        view.setState(previous => ({
          ...previous,
          input: {
            ...previous.input!,
            value,
            message:
              value === 'invalid' ? { text: 'That name already exists', severity: 'error' } : null
          }
        }))
      })
      fireEvent.click(view.getByRole('button', { name: 'New File…' }))
      flush()
      const input = view.getByRole('textbox', { name: 'New file name' }) as HTMLInputElement
      expect(input.closest('[aria-disabled="true"]')).toBeNull()
      expect(document.activeElement).toBe(input)
      fireEvent.input(input, { target: { value: 'invalid' } })
      flush()
      expect(view.getByRole('textbox', { name: 'New file name' })).toBe(input)
      expect(view.getByRole('alert').textContent).toBe('That name already exists')
      fireEvent.keyDown(input, { key: 'Enter' })
      expect(view.actions.input.commit).not.toHaveBeenCalled()
      fireEvent.input(input, { target: { value: 'created.json' } })
      flush()
      fireEvent.keyDown(input, { key: 'Enter' })
      expect(view.actions.input.commit).toHaveBeenCalledTimes(1)
      expect(
        capture.events.filter(
          event =>
            event.code === 'PRIMITIVE_IN_EFFECT_CALLBACK' ||
            event.code === 'STRICT_READ_UNTRACKED' ||
            event.code === 'REACTIVE_WRITE_IN_OWNED_SCOPE'
        )
      ).toEqual([])
    } finally {
      capture.stop()
    }
  })
})

it('hands a Rename menu action to the inline input after the menu releases focus', async () => {
  const view = setup(initialState())
  const onSelect = () => {
    view.setState(previous => ({
      ...previous,
      input: { creating: null, renaming: 'file-0000.json', value: 'file-0000.json', message: null }
    }))
  }
  view.actions.menu.mockReturnValue([[{ id: 'rename', label: 'Rename…', onSelect }]])
  vi.mocked(view.actions.input.commit).mockImplementation(() => {
    view.setState(previous => ({ ...previous, input: undefined }))
  })
  fireEvent.click(await view.findByRole('button', { name: 'Actions for file-0000.json' }))
  flush()
  const item = await within(document.body).findByRole('menuitem', { name: 'Rename…' })
  fireEvent.click(item)
  flush()
  const input = (await view.findByRole('textbox', { name: 'Rename' })) as HTMLInputElement
  await vi.waitFor(() => expect(document.activeElement).toBe(input))
  expect(input.selectionEnd).toBe(9)
  expect(view.actions.input.commit).not.toHaveBeenCalled()
  expect(view.actions.input.cancel).not.toHaveBeenCalled()
})

it('asks which feature to open for a shared asset and dispatches the exact chosen key', async () => {
  const state = initialState()
  state.features = {
    path: 'RP/textures/shared.png',
    loading: false,
    error: null,
    choices: [
      { key: 'feature:cow', label: 'demo:cow', seedPath: 'BP/entities/cow.json', count: 3 },
      { key: 'feature:pig', label: 'demo:pig', seedPath: 'BP/entities/pig.json', count: 4 }
    ]
  }
  const view = setup(state)
  const dialog = await within(document.body).findByRole('dialog', { name: 'Open as Feature Group' })
  expect(view.actions.featureGroups.choose).not.toHaveBeenCalled()
  fireEvent.input(within(dialog).getByRole('combobox', { name: 'Open as Feature Group' }), {
    target: { value: 'pig' }
  })
  flush()
  expect(within(dialog).queryByRole('option', { name: /demo:cow/ })).toBeNull()
  fireEvent.click(within(dialog).getByRole('option', { name: /demo:pig/ }))
  expect(view.actions.featureGroups.choose).toHaveBeenCalledWith('feature:pig')
  expect(view.actions.featureGroups.close).not.toHaveBeenCalled()
  fireEvent.click(within(dialog).getByRole('button', { name: 'Close dialog' }))
  expect(view.actions.featureGroups.close).toHaveBeenCalled()
})

it('does not show a chooser while a single feature is opening', async () => {
  const state = initialState()
  state.features = {
    path: 'cow.json',
    loading: true,
    error: null,
    choices: [{ key: 'cow', label: 'Cow', seedPath: 'cow.json', count: 2 }]
  }
  setup(state)
  await dialogsLoaded()
  expect(within(document.body).queryByRole('dialog', { name: 'Open as Feature Group' })).toBeNull()
})

it('shows a missing feature message only once', async () => {
  const state = initialState()
  const error = 'No connected feature found for this file.'
  state.features = { path: 'notes.txt', loading: false, error, choices: [] }
  setup(state)
  const dialog = await within(document.body).findByRole('dialog', { name: 'Open as Feature Group' })
  expect(within(dialog).getAllByText(error)).toHaveLength(1)
  expect(within(dialog).getByRole('alert').textContent).toBe(error)
})

function vanillaState(
  patch: Partial<SidebarVanillaImportSnapshot> = {}
): SidebarVanillaImportSnapshot {
  return {
    open: true,
    mode: 'group',
    stage: 'pick',
    catalog: {
      loading: false,
      missing: false,
      error: null,
      version: { edition: 'stable', version: '1.21.50', revision: 'r1' },
      files: [
        { path: 'behavior_pack/entities/pig.json' },
        { path: 'behavior_pack/entities/cow.json' }
      ]
    },
    packs: {
      state: { status: { kind: 'missing' }, install: { kind: 'idle' } },
      canDownload: true
    },
    selection: null,
    review: { loading: false, error: null, entries: [] },
    overwrite: false,
    pending: false,
    error: null,
    ...patch
  }
}

it('searches the vanilla catalog of the release chosen in settings', async () => {
  const state = initialState()
  state.vanilla = vanillaState()
  const view = setup(state)
  const dialog = await within(document.body).findByRole('dialog', {
    name: 'Import Vanilla Feature Group'
  })
  expect(within(dialog).getByText(/Minecraft 1\.21\.50/)).toBeTruthy()
  fireEvent.input(within(dialog).getByRole('combobox', { name: 'Import Vanilla Feature Group' }), {
    target: { value: 'pig' }
  })
  flush()
  expect(within(dialog).queryByRole('option', { name: /cow\.json/ })).toBeNull()
  fireEvent.click(within(dialog).getByRole('option', { name: /pig\.json/ }))
  expect(view.actions.vanillaImport.select).toHaveBeenCalledWith('behavior_pack/entities/pig.json')
  expect(within(dialog).queryByRole('combobox', { name: 'Release' })).toBeNull()
})

it('offers to download vanilla packs when none are installed', async () => {
  const state = initialState()
  state.vanilla = vanillaState({
    catalog: { loading: false, missing: true, error: null, version: null, files: [] }
  })
  const view = setup(state)
  const dialog = await within(document.body).findByRole('dialog', {
    name: 'Import Vanilla Feature Group'
  })
  expect(within(dialog).getByText('No vanilla packs downloaded yet')).toBeTruthy()
  fireEvent.click(within(dialog).getByRole('button', { name: 'Download…' }))
  expect(view.actions.vanillaImport.requestPacks).toHaveBeenCalled()
  view.setState({
    ...state,
    vanilla: {
      ...state.vanilla!,
      packs: {
        state: {
          status: { kind: 'missing' },
          install: { kind: 'running', progress: { phase: 'download', completed: 1, total: 4 } }
        },
        canDownload: true
      }
    }
  })
  flush()
  expect(within(dialog).queryByRole('button', { name: 'Download…' })).toBeNull()
  expect(within(dialog).getByRole('progressbar', { name: 'Installing vanilla packs' })).toBeTruthy()
})

it('reviews vanilla imports and asks before replacing existing files', async () => {
  const state = initialState()
  state.vanilla = vanillaState({
    stage: 'review',
    selection: 'behavior_pack/entities/pig.json',
    review: {
      loading: false,
      error: null,
      entries: [
        { source: 'behavior_pack/entities/pig.json', path: 'BP/entities/pig.json', status: 'new' },
        {
          source: 'behavior_pack/loot_tables/entities/pig.json',
          path: 'BP/loot_tables/entities/pig.json',
          status: 'exists',
          reason: 'Already in this project.'
        },
        {
          source: 'resource_pack/entity/pig.entity.json',
          path: null,
          status: 'unavailable',
          reason: 'This project has no resource pack.'
        }
      ]
    }
  })
  const view = setup(state)
  const dialog = await within(document.body).findByRole('dialog', {
    name: 'Import Vanilla Feature Group'
  })
  expect(
    within(dialog).getByRole('treeitem', { name: /BP\/loot_tables\/entities\/pig\.json/ })
  ).toBeTruthy()
  expect(within(dialog).getByText('This project has no resource pack.')).toBeTruthy()
  expect(within(dialog).getByText('1 file already exists and is kept.')).toBeTruthy()
  fireEvent.click(within(dialog).getByRole('button', { name: 'Import 1 file' }))
  expect(view.actions.vanillaImport.confirm).toHaveBeenCalled()
  fireEvent.click(within(dialog).getByRole('switch', { name: 'Replace existing files' }))
  expect(view.actions.vanillaImport.setOverwrite).toHaveBeenCalledWith(true)
  view.setState({ ...state, vanilla: { ...state.vanilla!, overwrite: true } })
  flush()
  expect(within(dialog).getByRole('button', { name: 'Import 2 files' })).toBeTruthy()
  expect(within(dialog).getByText('Replace')).toBeTruthy()
  expect(within(dialog).queryByText(/already exists and is kept/)).toBeNull()
  expect(within(dialog).getByText('1 existing file will be replaced.')).toBeTruthy()
  fireEvent.click(within(dialog).getByRole('button', { name: 'Back' }))
  expect(view.actions.vanillaImport.back).toHaveBeenCalled()
})

it('virtualizes bulk import review and lets an active import minimize into the footer', async () => {
  const state = initialState()
  state.vanilla = vanillaState({
    stage: 'review',
    pending: true,
    review: {
      loading: false,
      error: null,
      entries: Array.from({ length: 5000 }, (_, index) => ({
        source: `behavior_pack/entities/${index}.json`,
        path: `BP/entities/${index}.json`,
        status: 'new' as const
      }))
    }
  })
  const dock = document.createElement('div')
  dock.dataset.taskProgressDock = ''
  document.body.append(dock)
  const view = setup(state)
  const finished = Promise.resolve()
  const animate = vi.fn(() => ({ finished, cancel: vi.fn() }))
  const previousMotion = document.documentElement.dataset.salpMotion
  document.documentElement.dataset.salpMotion = 'full'
  const previousAnimate = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'animate')
  Object.defineProperty(HTMLElement.prototype, 'animate', { value: animate, configurable: true })
  const geometry = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 10,
    y: 20,
    width: 400,
    height: 200,
    top: 20,
    left: 10,
    bottom: 220,
    right: 410,
    toJSON() {}
  })
  try {
    const dialog = await within(document.body).findByRole('dialog', {
      name: 'Import Vanilla Feature Group'
    })
    expect(within(dialog).getAllByRole('treeitem').length).toBeLessThan(50)
    const minimize = within(dialog)
      .getAllByRole('button', { name: 'Continue in background', exact: true })
      .find(button => !button.hasAttribute('aria-label'))!
    expect((minimize as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(minimize)
    expect(view.actions.vanillaImport.close).toHaveBeenCalledOnce()
    expect(animate).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ opacity: 0 })]),
      expect.objectContaining({ duration: 260 })
    )
    await finished
  } finally {
    view.unmount()
    dock.remove()
    geometry.mockRestore()
    if (previousAnimate) Object.defineProperty(HTMLElement.prototype, 'animate', previousAnimate)
    else delete (HTMLElement.prototype as Partial<HTMLElement>).animate
    if (previousMotion === undefined) delete document.documentElement.dataset.salpMotion
    else document.documentElement.dataset.salpMotion = previousMotion
  }
})

it('duplicates an entity under the suggested or an edited identifier', async () => {
  const state = initialState()
  state.duplicate = {
    request: { path: 'BP/entities/pig.json', kind: 'entity', label: 'Entity' },
    original: {
      base: { identifier: 'demo:pig' },
      suggested: { identifier: 'demo:pig_2', name: 'Pig' },
      named: true
    }
  }
  const view = setup(state)
  const dialog = await within(document.body).findByRole('dialog', { name: 'Duplicate Entity' })
  await settled()
  const identifier = within(dialog).getByRole('textbox', { name: 'Identifier' }) as HTMLInputElement
  // The planner's suggestion: a number when taken, never a `Copy` to delete.
  expect(identifier.value).toBe('demo:pig_2')
  expect((within(dialog).getByRole('textbox', { name: 'Name' }) as HTMLInputElement).value).toBe(
    'Pig'
  )
  fireEvent.input(identifier, { target: { value: 'demo:mud_pig' } })
  flush()
  expect((within(dialog).getByRole('textbox', { name: 'Name' }) as HTMLInputElement).value).toBe(
    'Mud Pig'
  )
  // Shared by default, as the planner's inspection reports linked files.
  const copyLinked = within(dialog).getByRole('checkbox', {
    name: 'Copy models and textures'
  })
  expect(
    copyLinked.getAttribute('aria-checked') ?? String((copyLinked as HTMLInputElement).checked)
  ).toBe('false')
  fireEvent.click(copyLinked)
  flush()
  fireEvent.click(within(dialog).getByRole('button', { name: 'Duplicate' }))
  expect(view.actions.duplicateFeature.create).toHaveBeenCalledWith({
    identifier: 'demo:mud_pig',
    name: 'Mud Pig',
    copyLinkedFiles: true
  })
  view.setState({
    ...state,
    duplicate: {
      ...state.duplicate,
      error: 'Already in the project: BP/entities/mud_pig.json'
    }
  })
  flush()
  expect(within(dialog).getByText('Already in the project: BP/entities/mud_pig.json')).toBeTruthy()
})

it('asks no name for a feature the game does not name', async () => {
  const state = initialState()
  state.duplicate = {
    request: { path: 'RP/particles/spark.json', kind: 'particle', label: 'Particle' },
    original: {
      base: { identifier: 'demo:spark' },
      suggested: { identifier: 'demo:spark_2', name: 'Spark' },
      named: false
    }
  }
  const view = setup(state)
  const dialog = await within(document.body).findByRole('dialog', { name: 'Duplicate Particle' })
  await settled()
  expect(within(dialog).getByRole('textbox', { name: 'Identifier' })).toBeTruthy()
  expect(within(dialog).queryByRole('textbox', { name: 'Name' })).toBeNull()
  // The planner refuses a name for a kind without one, so none is sent.
  fireEvent.click(within(dialog).getByRole('button', { name: 'Duplicate' }))
  expect(view.actions.duplicateFeature.create).toHaveBeenCalledWith({
    identifier: 'demo:spark_2',
    copyLinkedFiles: false
  })
})
