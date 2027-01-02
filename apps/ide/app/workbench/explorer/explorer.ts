import type { WorkspaceMove } from '@salplabs/ide-core/workspace'
import { createExplorerNavigation } from './explorerNavigation'
import { createEffect, createMemo, createSignal, onCleanup, untrack } from '@solidjs/signals'
import type { MenuItem } from '@salplabs/ui'
import { createKeySet } from '@salplabs/ui/key-set'
import type { ExplorerHost } from './explorerHost'
import type { SidebarProjectOperation } from '~/shell/sidebar/sidebarHost'
import type { AppMenuSections } from '~/shell/menus/contextMenu'
import type { ExplorerClipboardStore } from './explorerClipboard'
import {
  directoryOf,
  findRow,
  indexGitDecorations,
  parentPath,
  type FileTreeEntry
} from './fileTree'
import { preferenceSnapshot } from '~/settings/preferences'
import type { VanillaImportMode } from '~/vanillaPacks/vanillaImport'
import type { NotificationSink } from '~/shell/notifications/notifications'
import { resolveDirectoryIcon } from '~/project/packAppearance'
import { STARTUP_MARKS, markStartup } from '~/shared/startupMarks'
import { createOpenEditors, createSavedGroups } from './editorSections'
import type { SavedTabGroups } from '~/workbench/tabs/useSavedTabGroups'
import { useExplorerCommands } from './useExplorerCommands'
import { useExplorerTree, type ExplorerEntryRow, type ExplorerRow } from './useExplorerTree'
import { createPanelDraft } from '~/shell/sidebar/draft'

export type { ExplorerEntryRow, ExplorerRow }
const sameValues = (left: readonly unknown[], right: readonly unknown[]) =>
  left.every((value, index) => value === right[index])
export type Explorer = ReturnType<typeof createExplorer>

/** What the Explorer reads and does. The tree, its commands and the documents keep owning their state. */
export function createExplorer(options: {
  host: ExplorerHost
  toast: NotificationSink
  clipboardStore: ExplorerClipboardStore
  subscribeMoves(listener: (move: WorkspaceMove) => void): () => void
  savedGroups?: SavedTabGroups | null
  touchedPaths?: () => Iterable<string>
  /** Whether the user can see the Explorer. It follows the active tab only then. */
  shown?: () => boolean
  /** Changes when the documents start over, even in the same project. */
  ownerRevision?: () => unknown
}) {
  const { host, toast } = options
  let disposed = false
  const activation = createMemo(
    () => [host.readProject?.(), host.fs, host.projectKey, options.ownerRevision?.()],
    { equals: sameValues }
  )
  // Another project starts over with these.
  const [error, setError] = createSignal<string | null>(() => (activation(), null))
  const [focused, setFocused] = createSignal<string | null>(() => (activation(), null))
  const [selection, setSelection] = createSignal<readonly string[]>(() => (activation(), []))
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
  const openVanillaImport = safe(async (mode: VanillaImportMode) => {
    const project = host.captureProjectOperation()
    const vanillaImport = await host.vanillaImport?.load()
    if (project?.isCurrent()) vanillaImport?.open(mode)
  })

  const tree = useExplorerTree({
    fs: () => host.fs,
    revisionNow: host.revisionNow,
    projectKey: () => host.projectKey,
    filterInput: () => draft.filter,
    setFilterInput: filter => updateDraft({ filter }),
    listProjectFiles: () => host.listProjectFiles(),
    onError: message => {
      if (!disposed) setError(message)
    }
  })
  onCleanup(
    options.subscribeMoves(move => {
      tree.remapExpanded(move)
      setFocused(path => path && (move.destination(path) ?? path))
      setSelection(paths => paths.map(path => move.destination(path) ?? path))
    })
  )
  const { revealRequest, reveal, isBehind, activePaths } = createExplorerNavigation(
    host,
    tree,
    activation,
    options.shown,
    safely
  )
  const actions = useExplorerCommands({
    host,
    tree,
    toast,
    clipboardStore: options.clipboardStore,
    reveal
  })
  const { rows, pendingCreate, renamingPath, filterInput, setFilterInput } = tree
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
  const rootEntries = createMemo(() => tree.children().get(''))
  /** Root pack folders have a color of their own, so they also sum up what the project contains. */
  const packs = createMemo(() =>
    (rootEntries() ?? []).flatMap(({ path, name, kind }) => {
      const color = kind === 'directory' && resolveIcon(path, kind).color
      return color ? [{ path, name, color }] : []
    })
  )

  const agentPaths = createKeySet(() => {
    const paths = new Set<string>()
    for (const path of options.touchedPaths?.() ?? []) {
      paths.add(path)
      // The folders above a known one are known too.
      for (let parent = parentPath(path); parent && !paths.has(parent); parent = parentPath(parent))
        paths.add(parent)
    }
    return paths
  })
  const gitIndex = createMemo(() => indexGitDecorations(host.gitStatus?.entries ?? []))
  // Every row on screen reads all of these, so they are one value. The first four change as a whole.
  const decorations = createMemo(() => ({
    cut: actions.cutPaths(),
    problems: host.problems,
    git: gitIndex(),
    unused: host.unusedFiles,
    unsavedPaths: host.unsavedPaths,
    agentPaths
  }))

  /** A menu acts only in the project that it was opened in. */
  function menuItems(sections: AppMenuSections, stillValid?: () => boolean): MenuItem[][] {
    const owner = host.captureProjectOperation()
    const map = (groups: AppMenuSections, prefix: string): MenuItem[][] =>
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
      const imports: AppMenuSections = []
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
            onSelect: () => openVanillaImport('file')
          },
          {
            label: 'Vanilla Feature Group…',
            icon: 'i-lucide-boxes',
            onSelect: () => openVanillaImport('group')
          }
        ])
      if (imports.length)
        sections[0].push({ label: 'Import', icon: 'i-lucide-import', children: imports })
    }
    return menuItems(sections)
  }

  let dragging: { owner: SidebarProjectOperation; paths: readonly string[] } | null = null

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
    dragging = null
    actions.cancelInput()
    actions.closeDelete()
    actions.setTrashOpen(false)
    void safely(async () => {
      await tree.initialize()
      markStartup(STARTUP_MARKS.explorerReady)
    })
    // Not during the many reads of a project that opens.
    const sweep = setTimeout(() => void safely(actions.sweepTrash), 1500)
    return () => clearTimeout(sweep)
  })
  // A command reads the folders it needs before selecting a row. Wait for it to finish,
  // then refresh the other folders once for the whole batch.
  let refreshed = untrack(() => host.refreshRevision)
  createEffect(
    () => [host.refreshRevision, actions.pending(), activation()] as const,
    ([next, pending]) => {
      if (pending || next === refreshed) return
      const timer = setTimeout(() => {
        refreshed = next
        void safely(() => tree.refresh(next))
      }, 40)
      return () => clearTimeout(timer)
    }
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
    host.setClipboardTarget?.(null)
    tree.dispose()
  })

  return {
    projectName: () => host.projectName ?? 'File Explorer',
    hasProject: () => !!host.fs,
    rows,
    packs,
    loading: tree.loading,
    pending: actions.pending,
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
      query: filterInput,
      setQuery: setFilterInput,
      active: tree.isFiltering,
      loading: tree.filterLoading,
      count: tree.filterMatchCount
    },
    /** The name being typed, of a new entry or of the one at `renaming`. */
    input: {
      creating: pendingCreate,
      renaming: renamingPath,
      value: actions.inputValue,
      setValue: actions.setInputValue,
      message: actions.inputMessage,
      commit: safe(() => (pendingCreate() ? actions.commitCreate() : actions.commitRename())),
      cancel: actions.cancelInput
    },
    open: safe(
      (
        row: ExplorerRow,
        { pinned, side, repeat }: { pinned?: boolean; side?: boolean; repeat?: boolean } = {}
      ) => {
        if (row.type !== 'entry' || renamingPath() === row.path) return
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
      if (row.type === 'entry' && renamingPath() !== row.path) actions.startRename(row)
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
      setFilterInput('')
      // The root row is ready before its children. A slow listing must not steal focus later.
      reveal(path, true, 'start')
      if (!tree.expanded().has(path)) return tree.expand(path)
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
      if (disposed || !owner || renamingPath() === row.path) return null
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
      close: actions.closeDelete,
      setConnected: actions.setDeleteConnected,
      confirm: safe(actions.confirmDelete)
    },
    trash: {
      open: actions.trashOpen,
      setOpen: actions.setTrashOpen,
      entries: actions.trashEntries,
      error: actions.trashError,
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
