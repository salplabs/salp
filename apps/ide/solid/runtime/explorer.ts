import {
  createEffect,
  createMemo,
  createProjection,
  createSignal,
  onCleanup,
  untrack
} from '@solidjs/signals'
import type { MenuItem } from '@salplabs/ui'
import { inNextFrame } from '~/runtime/nextFrame'
import { whenSettled } from '~/runtime/settled'
import type { SidebarHost, SidebarOpenEditor, SidebarProjectOperation } from '~/shared/sidebarHost'
import type { IdeMenuSections } from '~/utils/contextMenu'
import type { ExplorerClipboardStore } from '~/utils/explorerClipboard'
import {
  directoryOf,
  findRow,
  indexGitDecorations,
  parentPath,
  type FileTreeEntry
} from '~/utils/fileTree'
import { preferenceSnapshot } from '~/utils/idePreferences'
import type { NotificationSink } from '~/utils/notifications'
import { resolveDirectoryIcon } from '~/utils/packAppearance'
import { STARTUP_MARKS, markStartup } from '~/utils/startupMarks'
import type { SavedTabGroup } from '~/workbench/editor/savedTabGroups'
import type { SavedTabGroups } from '~/workbench/editor/useSavedTabGroups'
import { useExplorerCommands } from '../../app/components/sidebar/views/explorer/useExplorerCommands'
import {
  useExplorerTree,
  type ExplorerEntryRow,
  type ExplorerRow
} from '../../app/components/sidebar/views/explorer/useExplorerTree'
import { createPanelDraft } from './panels/draft'

export type { ExplorerEntryRow, ExplorerRow }
export type OpenEditorRow =
  | (SidebarOpenEditor & { type: 'editor'; key: string; grouped: boolean })
  | { type: 'group'; key: string; label: string; groupId: string }
type RevealRequest = {
  /** Without one, only the tree takes the focus. */
  key: string | null
  focus: boolean
  align: 'auto' | 'center' | 'start'
}
const sameValues = (left: readonly unknown[], right: readonly unknown[]) =>
  left.every((value, index) => value === right[index])
const editorKey = (editor: SidebarOpenEditor) => `${editor.groupId}:${editor.tabId}`
export type Explorer = ReturnType<typeof createExplorer>

/** What the Explorer reads and does. The tree, its commands and the documents keep owning their state. */
export function createExplorer(options: {
  host: SidebarHost
  toast: NotificationSink
  clipboardStore?: ExplorerClipboardStore
  savedGroups?: SavedTabGroups | null
  touchedPaths?: () => Iterable<string>
  /** Whether the user can see the Explorer. It follows the active tab only then. */
  shown?: () => boolean
  /** Changes when the documents start over, even in the same project. */
  ownerRevision?: () => unknown
}) {
  const { host, toast } = options
  let disposed = false
  let revealSerial = 0
  const activation = createMemo(
    () => [host.readProject?.(), host.fs, host.projectKey, options.ownerRevision?.()],
    { equals: sameValues }
  )
  // Another project starts over with these.
  const [error, setError] = createSignal<string | null>(() => (activation(), null))
  const [focused, setFocused] = createSignal<string | null>(() => (activation(), null))
  const [selection, setSelection] = createSignal<readonly string[]>(() => (activation(), []))
  const [revealRequest, requestReveal] = createSignal<RevealRequest | null>(
    () => (activation(), null)
  )
  const [draft, updateDraft] = createPanelDraft(host, 'explorer', { filter: '' })

  function report(cause: unknown, title = 'Could not complete Explorer action') {
    if (disposed) return
    toast.add({
      title,
      description: cause instanceof Error ? cause.message : String(cause),
      color: 'error'
    })
  }
  /**
   * Runs a command on the state as it is then, which is no dependency of who asks for it. Reports
   * what fails, unless its project is gone by then.
   */
  async function safely(operation: () => unknown) {
    if (disposed) return
    const owner = untrack(() => host.captureProjectOperation())
    try {
      await untrack(operation)
    } catch (cause) {
      if (!owner || owner.isCurrent()) report(cause)
    }
  }
  const safe =
    <Args extends unknown[]>(operation: (...args: Args) => unknown) =>
    (...args: Args) =>
      void safely(() => operation(...args))

  function reveal(
    key: string,
    focus = false,
    align: RevealRequest['align'] = 'auto',
    serial = ++revealSerial
  ) {
    void whenSettled(() => {
      if (serial === revealSerial) requestReveal({ key, focus, align })
    })
  }
  const tree = useExplorerTree({
    fs: () => host.fs,
    projectKey: () => host.projectKey,
    filterInput: [() => draft.filter, filter => updateDraft({ filter })],
    listProjectFiles: () => host.listProjectFiles(),
    onError: message => {
      if (!disposed) setError(message)
    }
  })
  const actions = useExplorerCommands({
    host,
    tree,
    toast,
    clipboardStore: options.clipboardStore,
    reveal
  })
  const { rows, pendingCreate, renamingPath, filterInput } = tree
  const focusedRow = () => {
    const row = findRow(rows(), focused())
    return row?.type === 'entry' ? row : null
  }
  function selectedRows() {
    const keys = new Set(selection())
    const found: ExplorerEntryRow[] = []
    if (keys.size)
      for (const row of rows()) {
        if (row.type === 'entry' && keys.has(row.key)) found.push(row)
        if (found.length === keys.size) break
      }
    return found
  }

  /** Reactive, so a row follows the icon it shows and no list of icons has to be published. */
  const resolveIcon = (path: string, kind: FileTreeEntry['kind'], expanded = false) =>
    kind === 'directory'
      ? resolveDirectoryIcon(path, expanded, host.packRoots)
      : host.resolveFileIcon(path)
  const rootEntries = createMemo(() => tree.children[0]().get(''))
  /** Root pack folders have a color of their own, so they also sum up what the project contains. */
  const packs = createMemo(() =>
    (rootEntries() ?? []).flatMap(({ path, name, kind }) => {
      const color = kind === 'directory' && resolveIcon(path, kind).color
      return color ? [{ path, name, color }] : []
    })
  )

  /** What someone asked for since the tab changed wins over following the tab. */
  let requests = 0
  // Another tab shows its text first. Finding its row in the tree costs as much again.
  const followed = createMemo<string | null>(path =>
    path === undefined || (options.shown?.() ?? true) ? host.activePath : path
  )
  const active = inNextFrame(() => ({ path: followed(), requests }))
  /** The tab changed, or did while the Explorer was hidden, and the tree has yet to go there. */
  const isBehind = () => !!host.activePath && active().path !== host.activePath
  let focusOnArrival = false
  /** By path, so that another tab only reaches the row that it leaves and the one that it enters. */
  const activePaths = createProjection<Record<string, boolean>>(draft => {
    const { path } = active()
    for (const other in draft) if (other !== path) delete draft[other]
    if (path) draft[path] = true
  }, {})
  const gitIndex = createMemo(() => indexGitDecorations(host.gitStatus?.entries ?? []))
  const agentTouched = createMemo(() => {
    const paths = new Set<string>()
    for (const path of options.touchedPaths?.() ?? []) {
      paths.add(path)
      // The folders above a known one are known too.
      for (let parent = parentPath(path); parent && !paths.has(parent); parent = parentPath(parent))
        paths.add(parent)
    }
    return paths
  })
  // The open editors also change with the active tab, which must not reach every row.
  const dirtyPaths = createMemo(
    () => new Set(host.openEditors.filter(editor => editor.dirty).map(editor => editor.path)),
    {
      equals: (left, right) => left.size === right.size && [...left].every(path => right.has(path))
    }
  )
  // Every row on screen reads all of it, so one value is cheaper to follow than six.
  const decorations = createMemo(() => ({
    dirty: dirtyPaths(),
    cut: actions.cutPaths(),
    problems: host.problems,
    git: gitIndex(),
    agentChanged: agentTouched(),
    unused: host.unusedFiles
  }))

  /** A menu acts only in the project that it was opened in. */
  function menuItems(sections: IdeMenuSections, stillValid?: () => boolean): MenuItem[][] {
    const owner = host.captureProjectOperation()
    const map = (groups: IdeMenuSections, prefix: string): MenuItem[][] =>
      groups
        .map((group, section) =>
          group
            .filter(item => item.type !== 'separator')
            .map((item, index) => {
              const id = `${prefix}${section}:${index}`
              return {
                id,
                label: item.label ?? '',
                description: item.description,
                iconName: item.icon,
                disabled: item.disabled || item.type === 'label',
                checked: item.checked,
                danger: item.color === 'error',
                shortcuts: item.kbds,
                quick: item.quick,
                children: item.children && map(item.children, `${id}/`),
                onSelect: safe(() => {
                  if (item.disabled || (owner && !owner.isCurrent()) || stillValid?.() === false)
                    return
                  return item.onSelect?.()
                })
              }
            })
        )
        .filter(group => group.length)
    return disposed ? [] : map(sections, '')
  }
  function fileMenu(target: ExplorerEntryRow | null, selected: readonly ExplorerRow[]) {
    const sections = actions.contextMenu(
      target,
      selected.filter(row => row.type === 'entry')
    )
    // Imports land in a folder, so they sit with its New… items; files don't offer them.
    if (host.fs && target?.kind !== 'file' && sections[0]) {
      const imports: IdeMenuSections = []
      if (host.pickImportFiles)
        imports.push([
          {
            label: 'Files…',
            icon: 'i-lucide-file-input',
            onSelect: () => host.pickImportFiles?.(target?.path)
          }
        ])
      if (host.vanillaImport)
        imports.push([
          {
            label: 'Vanilla File…',
            icon: 'i-lucide-file-box',
            onSelect: () => host.vanillaImport?.open('file')
          },
          {
            label: 'Vanilla Feature Group…',
            icon: 'i-lucide-boxes',
            onSelect: () => host.vanillaImport?.open('group')
          }
        ])
      if (imports.length)
        sections[0].push({ label: 'Import', icon: 'i-lucide-import', children: imports })
    }
    return menuItems(sections)
  }

  let dragging: { owner: SidebarProjectOperation; paths: readonly string[] } | null = null

  /** Follows the active tab, or goes where someone asked, which also takes the focus and the filter. */
  async function revealPath(
    path: string,
    asked: boolean,
    align: RevealRequest['align'],
    focus = asked
  ) {
    const owner = host.captureProjectOperation()
    if (!owner || (!asked && tree.isFiltering())) return
    if (asked) filterInput[1]('')
    // Reserve the reveal before loading. A later request can finish first.
    const serial = ++revealSerial
    await owner.run(() => tree.expandAncestors(path))
    if (!disposed && owner.isCurrent()) reveal(path, focus, align, serial)
  }

  /** Whether the tree has the focus, or a menu that was opened for it. */
  const [ownsEdit, setOwnsEdit] = createSignal(false)
  const clipboardSubjects = () => {
    const selected = selectedRows()
    const row = selected.length ? null : focusedRow()
    return row ? [row] : selected
  }
  const clipboardTarget = createMemo(
    () => {
      if (!ownsEdit()) return null
      const row = focusedRow()
      return {
        // Every arrow key runs this: collecting the selection reads all rows, so only without a row.
        canCopy: row !== null || selectedRows().length > 0,
        canPaste: actions.canPasteInto(row),
        copy: safe(() => actions.setClipboard(clipboardSubjects(), 'copy')),
        cut: safe(() => actions.setClipboard(clipboardSubjects(), 'cut')),
        paste: safe(() => actions.paste(focusedRow()))
      }
    },
    {
      equals: (left, right) =>
        left?.canCopy === right?.canCopy && left?.canPaste === right?.canPaste
    }
  )
  createEffect(clipboardTarget, target => {
    // The host's setter may return the target, which Solid would take for the effect's cleanup.
    host.setClipboardTarget?.(target)
  })

  createEffect(activation, () => {
    revealSerial++
    dragging = null
    actions.cancelInput()
    actions.setDeleteOpen(false)
    actions.setTrashOpen(false)
    void safely(async () => {
      await tree.initialize()
      markStartup(STARTUP_MARKS.explorerReady)
    })
    // Not during the many reads of a project that opens.
    const sweep = setTimeout(() => void safely(actions.sweepTrash), 1500)
    return () => clearTimeout(sweep)
  })
  createEffect(
    () => host.refreshRevision,
    () => void safely(tree.refresh),
    { defer: true }
  )
  createEffect(
    active,
    ({ path, requests: before }) => {
      const focus = focusOnArrival
      focusOnArrival = false
      if (path && before === requests) void safely(() => revealPath(path, false, 'auto', focus))
    },
    { defer: true }
  )
  createEffect(
    () => host.revealRequest,
    request => {
      requests++
      if (request) void safely(() => revealPath(request.path, true, 'center'))
    },
    { defer: true }
  )
  createEffect(
    () => host.focusRequest,
    request => {
      if (request?.pane !== 'explorer') return
      if (untrack(isBehind)) focusOnArrival = true
      else {
        requests++
        revealSerial++
      }
      requestReveal({ key: null, focus: true, align: 'auto' })
    },
    { defer: true }
  )
  createEffect(
    () => host.createRequest,
    request => {
      if (request)
        void safely(() =>
          actions.startCreate(
            request.kind,
            (!isBehind() && directoryOf(focusedRow())) || parentPath(host.activePath ?? '')
          )
        )
    },
    { defer: true }
  )
  onCleanup(() => {
    disposed = true
    revealSerial++
    host.setClipboardTarget?.(null)
    tree.dispose()
  })

  return {
    projectName: () => host.projectName ?? 'File Explorer',
    hasProject: () => !!host.fs,
    rows,
    packs,
    loading: tree.loading[0],
    pending: actions.pending[0],
    error,
    dismissError: () => void setError(null),
    resolveIcon,
    activePaths,
    decorations,
    focused,
    setFocused,
    selection,
    setSelection,
    setOwnsEdit,
    revealRequest,
    filter: {
      query: filterInput[0],
      setQuery: filterInput[1],
      active: tree.isFiltering,
      loading: tree.filterLoading[0],
      count: tree.filterMatchCount[0]
    },
    /** The name being typed, of a new entry or of the one at `renaming`. */
    input: {
      creating: pendingCreate[0],
      renaming: renamingPath[0],
      value: actions.inputValue[0],
      setValue: actions.inputValue[1],
      message: actions.inputMessage,
      commit: safe(() => (pendingCreate[0]() ? actions.commitCreate() : actions.commitRename())),
      cancel: actions.cancelInput
    },
    open: safe(
      (
        row: ExplorerRow,
        { pinned, side, repeat }: { pinned?: boolean; side?: boolean; repeat?: boolean } = {}
      ) => {
        if (row.type !== 'entry' || renamingPath[0]() === row.path) return
        if (row.kind === 'directory') return repeat ? undefined : tree.toggle(row.path)
        return host.openFile(row.path, {
          preview: !pinned,
          side: side ?? false,
          // Previewing keeps the tree focused, so its shortcuts still act on the selected rows.
          preserveFocus: !pinned && !side
        })
      }
    ),
    rename: safe((row: ExplorerRow) => {
      if (row.type === 'entry' && renamingPath[0]() !== row.path) actions.startRename(row)
    }),
    /** Opens a folder, or goes to the first entry of an open one. */
    expand: safe((row: ExplorerRow) => {
      const index = rows().indexOf(row)
      if (index < 0 || row.type !== 'entry' || row.kind !== 'directory') return
      if (!row.expanded) return tree.toggle(row.path)
      const child = rows()[index + 1]
      if (child?.type === 'entry' && child.depth > row.depth) reveal(child.key)
    }),
    /** Closes a folder, or goes to the one that contains the row. */
    collapse: safe((row: ExplorerRow) => {
      if (row.type !== 'entry') return
      if (row.kind === 'directory' && row.expanded) return tree.toggle(row.path)
      const parent = parentPath(row.path)
      if (parent) reveal(parent)
    }),
    /** Expands a pack's folder and scrolls it to the top, even if the filter leaves it out. */
    revealPack: safe((path: string) => {
      filterInput[1]('')
      // The root row is ready before its children. A slow listing must not steal focus later.
      reveal(path, true, 'start')
      if (!tree.expanded[0]().has(path)) return tree.expand(path)
    }),
    /** Next to the focused row, unless a folder is given. */
    create: safe((kind: 'file' | 'directory', directory: string = directoryOf(focusedRow())) =>
      actions.startCreate(kind, directory)
    ),
    refresh: safe(() => {
      setError(null)
      return tree.refresh()
    }),
    collapseAll: tree.collapseAll,
    /** Not `safe`: every arrow key comes here, and the commands look after their own project. */
    keydown: (event: KeyboardEvent, row: ExplorerRow | null, selected: readonly ExplorerRow[]) =>
      actions.onKeydown(
        event,
        row?.type === 'entry' ? row : null,
        selected.filter(row => row.type === 'entry')
      ),
    menu: fileMenu,
    /** Starts moving an entry, with the selection when it holds it; null when it can't move. */
    startDrag(row: ExplorerEntryRow) {
      const owner = host.captureProjectOperation()
      if (disposed || !owner || renamingPath[0]() === row.path) return null
      const paths = selection().includes(row.key) ? selectedRows().map(row => row.path) : [row.path]
      dragging = { owner, paths }
      return { path: row.path, entryKind: row.kind, paths }
    },
    endDrag: () => {
      dragging = null
    },
    dropInto: safe((directory: string) => {
      if (dragging?.owner.isCurrent()) return actions.move(dragging.paths, directory)
    }),
    importFiles: safe((files: readonly File[], directory: string) =>
      host.importFiles ? host.importFiles(files, directory) : actions.importFiles(files, directory)
    ),
    deletion: {
      dialog: actions.deleteDialog,
      setOpen: actions.setDeleteOpen,
      setConnected: actions.setDeleteConnected,
      confirm: safe(actions.confirmDelete)
    },
    trash: {
      open: actions.trashOpen[0],
      setOpen: actions.setTrashOpen,
      entries: actions.trashEntries[0],
      error: actions.trashError[0],
      retentionDays: () => preferenceSnapshot().trashRetentionDays,
      refresh: safe(actions.refreshTrash),
      restore: safe(actions.restoreTrash),
      purge: safe(actions.purgeTrash),
      empty: safe(actions.emptyTrash)
    },
    featureGroups: host.featureGroups,
    vanillaImport: host.vanillaImport,
    duplicateFeature: host.duplicateFeature,
    openEditors: createOpenEditors(host, activation, menuItems),
    savedGroups:
      options.savedGroups &&
      createSavedGroups(options.savedGroups, host, activation, menuItems, report)
  }
}

type MenuItems = (sections: IdeMenuSections, stillValid?: () => boolean) => MenuItem[][]

function createOpenEditors(host: SidebarHost, activation: () => unknown, menuItems: MenuItems) {
  const [focused, setFocused] = createSignal<string | null>(() => (activation(), null))
  const [selection, setSelection] = createSignal<readonly string[]>(() => (activation(), []))
  // Nobody reads the rows until the section opens.
  const rows = createMemo(
    () => {
      const editors = host.openEditors
      const grouped = editors.some(editor => editor.groupId !== editors[0]!.groupId)
      const out: OpenEditorRow[] = []
      let lastGroup: string | null = null
      for (const editor of editors) {
        const { groupId } = editor
        if (grouped && groupId !== lastGroup)
          out.push({
            type: 'group',
            key: `group:${groupId}`,
            label: `Group ${editor.groupIndex + 1}`,
            groupId
          })
        lastGroup = groupId
        out.push({ ...editor, type: 'editor', key: editorKey(editor), grouped })
      }
      return out
    },
    { lazy: true }
  )
  const dirtyCount = createMemo(() =>
    host.openEditors.reduce((count, editor) => count + (editor.dirty ? 1 : 0), 0)
  )
  const editorsOf = (rows: readonly OpenEditorRow[]) => {
    const keys = new Set(rows.map(row => row.key))
    return host.openEditors.filter(
      editor => keys.has(editorKey(editor)) || keys.has(`group:${editor.groupId}`)
    )
  }
  return {
    rows,
    dirtyCount,
    focused,
    setFocused,
    selection,
    setSelection,
    open: (row: OpenEditorRow) => {
      if (row.type === 'editor') host.activateEditor(row.groupId, row.tabId)
    },
    close: (rows: readonly OpenEditorRow[]) => host.closeEditors(editorsOf(rows)),
    any: () => host.openEditors.length > 0,
    closeAll: () => host.closeEditors(host.openEditors),
    menu(row: OpenEditorRow | null, selected: readonly OpenEditorRow[]) {
      if (!row) return []
      const targets = editorsOf(selected.includes(row) ? selected : [row])
      if (!targets.length) return []
      const single = targets.length === 1 ? targets[0]! : null
      const others = host.openEditors.filter(
        editor => !targets.includes(editor) && (!single || editor.groupId === single.groupId)
      )
      const sections: IdeMenuSections = [
        [
          {
            label: single ? 'Close' : `Close ${targets.length} Editors`,
            icon: 'i-lucide-x',
            onSelect: () => host.closeEditors(targets)
          },
          {
            label: 'Close Others',
            icon: 'i-lucide-copy-x',
            disabled: !others.length,
            onSelect: () => host.closeEditors(others)
          },
          {
            label: 'Close All',
            icon: 'i-lucide-x-square',
            onSelect: () => host.closeEditors(host.openEditors)
          }
        ]
      ]
      if (single)
        sections.push([
          {
            label: 'Reveal in Explorer View',
            icon: 'i-lucide-locate-fixed',
            onSelect: () => host.revealInExplorer(single.path)
          },
          {
            label: 'Open to the Side',
            icon: 'i-lucide-columns-2',
            onSelect: () => host.openFile(single.path, { preview: false, side: true })
          }
        ])
      return menuItems(sections)
    }
  }
}

function createSavedGroups(
  saved: SavedTabGroups,
  host: SidebarHost,
  activation: () => unknown,
  menuItems: MenuItems,
  report: (cause: unknown, title: string) => void
) {
  const { list, loading, error } = saved
  const [focused, setFocused] = createSignal<string | null>(() => (activation(), null))
  const [selection, setSelection] = createSignal<readonly string[]>(() => (activation(), []))
  const exists = (group: SavedTabGroup) => saved.currentGroups().includes(group)
  type Request = { group: SavedTabGroup; owner: SidebarProjectOperation }
  let running: Request | null = null
  const [busyWith, setBusy] = createSignal<Request | null>(() => (activation(), null))
  const [renameRequest, setRenaming] = createSignal<Request | null>(() => (activation(), null))
  const listed = (request: Request | null) =>
    request && list[0]().includes(request.group) ? request.group : null
  const busy = createMemo(() => listed(busyWith()))
  const renaming = createMemo(() => listed(renameRequest()))
  const valid = (request: Request | null) =>
    !!request && request.owner.isCurrent() && exists(request.group)

  /** One at a time, as each one writes the list. */
  async function run(group: SavedTabGroup, operation: () => unknown, title: string) {
    const owner = host.captureProjectOperation()
    if (!owner || valid(running) || loading[0]() || !exists(group)) return
    const request = (running = { group, owner })
    setBusy(request)
    const current = () => running === request && owner.isCurrent()
    try {
      const done = await operation()
      if (!done && current() && error[0]()) report(error[0](), title)
    } catch (cause) {
      if (current()) report(cause, title)
    } finally {
      if (running === request) {
        running = null
        setBusy(null)
      }
    }
  }
  const open = (group: SavedTabGroup) =>
    run(group, () => saved.open(group.id), 'Could not open saved group')
  return {
    list: list[0],
    loading: loading[0],
    error: error[0],
    hasPending: saved.hasPending,
    updating: (group: SavedTabGroup) => busy() === group || saved.isSyncing(group.id),
    focused,
    setFocused,
    selection,
    setSelection,
    renaming,
    open,
    reload: () => void saved.reload().catch(cause => report(cause, 'Could not read saved groups')),
    cancelRename: () => setRenaming(null),
    rename(name: string) {
      const request = renameRequest()
      setRenaming(null)
      if (request && valid(request))
        void run(
          request.group,
          () => saved.rename(request.group.id, name),
          'Could not rename saved group'
        )
    },
    menu(group: SavedTabGroup | null) {
      if (!group || !exists(group)) return []
      const disabled = valid(running) || loading[0]()
      return menuItems(
        [
          [
            {
              label: 'Open Group',
              icon: 'i-lucide-panel-top',
              disabled,
              onSelect: () => open(group)
            },
            {
              label: 'Rename Saved Group',
              icon: 'i-lucide-pencil',
              disabled,
              onSelect: () => {
                const owner = host.captureProjectOperation()
                if (owner) setRenaming({ group, owner })
              }
            },
            {
              label: 'Save Tab Group',
              icon: 'i-lucide-bookmark-plus',
              disabled: disabled || saved.syncMode() !== 'manual' || saved.isSyncing(group.id),
              onSelect: () =>
                run(group, () => saved.syncSaved(group.id), 'Could not save tab group')
            }
          ],
          [
            {
              label: 'Remove Saved Group',
              icon: 'i-lucide-bookmark-minus',
              disabled,
              onSelect: () =>
                run(group, () => saved.remove(group.id), 'Could not remove saved group')
            }
          ]
        ],
        () => exists(group)
      )
    }
  }
}
