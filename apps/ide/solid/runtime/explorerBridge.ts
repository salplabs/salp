import { inNextFrame } from '~/runtime/nextFrame'
import { whenSettled } from '~/runtime/settled'
import { STARTUP_MARKS, markStartup } from '~/utils/startupMarks'
import { preferenceSnapshot } from '~/utils/idePreferences'
import { createEffect, createMemo, createSignal, onCleanup, untrack } from '@solidjs/signals'
import {
  beginOwnershipClose,
  createGenerationGate,
  finishOwnershipClose,
  initialOwnership,
  ownershipAcceptsWork,
  type GenerationGate,
  type OwnershipState
} from '@salpland/task-queue'

import { resolveDirectoryIcon } from '~/utils/packAppearance'
import type {
  SidebarHost,
  SidebarOpenEditor,
  SidebarProjectOperation
} from '../../app/shared/sidebarHost'
import {
  EXPLORER_INPUT_KEY,
  useExplorerTree
} from '../../app/components/sidebar/views/explorer/useExplorerTree'
import { useExplorerCommands } from '../../app/components/sidebar/views/explorer/useExplorerCommands'
import type { SavedTabGroups } from '../../app/workbench/editor/useSavedTabGroups'
import type { SavedTabGroup } from '../../app/workbench/editor/savedTabGroups'
import type { ExplorerClipboardStore } from '../../app/utils/explorerClipboard'
import type { IdeMenuSections } from '../../app/utils/contextMenu'
import type { NotificationSink } from '../../app/utils/notifications'
import {
  findRow,
  indexGitDecorations,
  parentPath,
  type FileTreeEntry
} from '../../app/utils/fileTree'
import type {
  ExplorerCommands,
  ExplorerDecorations,
  ExplorerMenuGroups,
  ExplorerMenuItem,
  ExplorerOpenEditorRow,
  ExplorerSnapshot
} from '../explorer/contracts'

const EMPTY_STRING_SET: ReadonlySet<string> = new Set()
const EMPTY_UNUSED_MAP: ReadonlyMap<string, string> = new Map()

/** Private explorer bridge lifecycle. reveal / withSavedAction / prepareMenu own their gates; callers never bump revealGate directly. */

type ExplorerBridgeLifecycle = {
  ownership: OwnershipState
  revealGate: GenerationGate
  menuGate: GenerationGate
  savedGate: GenerationGate
}

function initialExplorerBridge(): ExplorerBridgeLifecycle {
  return {
    ownership: initialOwnership(),
    revealGate: createGenerationGate(),
    menuGate: createGenerationGate(),
    savedGate: createGenerationGate()
  }
}

function explorerAcceptsWork(life: ExplorerBridgeLifecycle): boolean {
  return ownershipAcceptsWork(life.ownership) && !life.revealGate.disposed
}

function beginExplorerReveal(life: ExplorerBridgeLifecycle): {
  life: ExplorerBridgeLifecycle
  token: number
} {
  const token = life.revealGate.bump()
  return { life, token }
}

function beginExplorerMenu(life: ExplorerBridgeLifecycle): {
  life: ExplorerBridgeLifecycle
  token: number
} {
  const token = life.menuGate.bump()
  return { life, token }
}

function beginExplorerSavedAction(life: ExplorerBridgeLifecycle): {
  life: ExplorerBridgeLifecycle
  token: number
} {
  const token = life.savedGate.bump()
  return { life, token }
}

function disposeExplorerBridge(life: ExplorerBridgeLifecycle): ExplorerBridgeLifecycle {
  life.revealGate.dispose()
  life.menuGate.dispose()
  life.savedGate.dispose()
  return {
    ownership: finishOwnershipClose(beginOwnershipClose(life.ownership)),
    revealGate: life.revealGate,
    menuGate: life.menuGate,
    savedGate: life.savedGate
  }
}

type WorkbenchExplorerOptions = {
  host: SidebarHost
  toast: NotificationSink
  clipboardStore?: ExplorerClipboardStore
  savedGroups?: SavedTabGroups | null
  touchedPaths?: () => Iterable<string>
  /** The existing document activation revision, independent of project filesystem identity. */
  ownerRevision?: () => unknown
}

/** A projection of the one IDE session; the existing controllers retain all file/document ownership. */
export function useWorkbenchExplorer(options: WorkbenchExplorerOptions) {
  const { host, toast } = options
  const saved = options.savedGroups
  const error = createSignal<string | null>(null)
  let acceptedRevision = 0
  const revision = createSignal(0)
  const revealRequest = createSignal<ExplorerSnapshot['revealRequest']>(null)
  let activeSavedGroup: SavedTabGroup | null = null
  let acceptedSavedPending: symbol | null = null
  const savedPending = createSignal<string | null>(null)
  let acceptedSavedRename: SavedTabGroup | null = null
  const savedRename = createSignal<SavedTabGroup | null>(null)
  let savedRenameOwner: SidebarProjectOperation | null = null
  let life: ExplorerBridgeLifecycle = initialExplorerBridge()
  let dragging: {
    revision: number
    owner: SidebarProjectOperation
    paths: readonly string[]
  } | null = null
  const menuActions = new Map<string, () => unknown>()
  const currentSavedGroups = () => saved?.currentGroups?.() ?? saved?.list[0]() ?? []
  const disposed = () => !explorerAcceptsWork(life)

  function report(cause: unknown, title = 'Could not complete Explorer action') {
    toast.add({
      title,
      description: cause instanceof Error ? cause.message : String(cause),
      color: 'error'
    })
  }
  function safely(operation: () => unknown) {
    if (disposed()) return
    const owner = host.captureProjectOperation()
    const admitted = acceptedRevision
    try {
      void Promise.resolve(operation()).catch(cause => {
        if (!disposed() && admitted === acceptedRevision && (!owner || owner.isCurrent()))
          report(cause)
      })
    } catch (cause) {
      if (!disposed() && admitted === acceptedRevision && (!owner || owner.isCurrent()))
        report(cause)
    }
  }
  function reveal(
    key: string,
    focus = false,
    align: 'auto' | 'center' | 'start' = 'auto',
    serial = beginExplorerReveal(life).token
  ) {
    const admitted = acceptedRevision
    void whenSettled(() => {
      if (!disposed() && admitted === acceptedRevision && life.revealGate.isCurrent(serial))
        revealRequest[1](() => ({ serial, key, focus, align }))
    })
  }
  const tree = useExplorerTree({
    fs: () => host.fs,
    projectKey: () => host.projectKey,
    listProjectFiles: () => host.listProjectFiles(),
    onError: message => {
      if (!disposed()) error[1](() => message)
    }
  })
  const actions = useExplorerCommands({
    host,
    tree,
    toast,
    clipboardStore: options.clipboardStore,
    reveal
  })
  /** What someone asked for since the tab changed wins over following the tab. */
  let requests = 0
  // Another tab shows its text first. Finding its row in the tree costs as much again.
  const active = inNextFrame(() => ({ path: host.activePath ?? null, requests }))
  const gitIndex = createMemo(() => indexGitDecorations(host.gitStatus?.entries ?? []))
  const agentTouched = createMemo(() => {
    const paths = new Set<string>()
    for (const path of options.touchedPaths?.() ?? []) {
      paths.add(path)
      for (let parent = parentPath(path); parent; parent = parentPath(parent)) paths.add(parent)
    }
    return paths
  })
  const dirtyPaths = createMemo(
    () => new Set(host.openEditors.filter(editor => editor.dirty).map(editor => editor.path))
  )
  /** Reactive, so a row follows the icon it shows and no list of icons has to be published. */
  const resolveIcon: ExplorerSnapshot['resolveIcon'] = (path, kind, expanded = false) =>
    kind === 'directory'
      ? resolveDirectoryIcon(path, expanded, host.packRoots)
      : host.resolveFileIcon(path)
  // Every row on screen reads all of it, so one value is cheaper to follow than seven.
  const decorations = createMemo<ExplorerDecorations>(() => ({
    activePath: active().path,
    dirtyPaths: dirtyPaths(),
    cutPaths: actions.cutPaths() ?? EMPTY_STRING_SET,
    problems: host.problems,
    git: gitIndex(),
    agentChangedPaths: agentTouched(),
    unusedFiles: host.unusedFiles ?? EMPTY_UNUSED_MAP
  }))
  const openEditorRows = createMemo<ExplorerOpenEditorRow[]>(() => {
    const editors = host.openEditors
    const grouped = new Set(editors.map(editor => editor.groupId)).size > 1
    const out: ExplorerOpenEditorRow[] = []
    let lastGroup: string | null = null
    for (const editor of editors) {
      if (grouped && editor.groupId !== lastGroup) {
        out.push({
          type: 'group',
          key: `group:${editor.groupId}`,
          label: `Group ${editor.groupIndex + 1}`,
          groupId: editor.groupId
        })
        lastGroup = editor.groupId
      }
      out.push({ type: 'editor', key: editorKey(editor), ...editor, grouped })
    }
    return out
  })
  const inlineEdit = createMemo<ExplorerSnapshot['inlineEdit']>(() => {
    const create = tree.pendingCreate[0]()
    const rename = tree.renamingPath[0]()
    if (!create && !rename) return null
    const message = actions.inputMessage()
    return {
      kind: create ? 'create' : 'rename',
      key: create ? EXPLORER_INPUT_KEY : rename!,
      parent: create?.parent ?? parentPath(rename!),
      entryKind: create?.kind ?? tree.findEntry(rename!)?.kind ?? 'file',
      value: actions.inputValue[0](),
      message: message ? { severity: message.severity, message: message.text } : null,
      pending: actions.pending[0]()
    }
  })
  const dirtyEditors = createMemo(() =>
    host.openEditors.reduce((count, editor) => count + (editor.dirty ? 1 : 0), 0)
  )
  const savedRows = createMemo(
    () =>
      saved?.list[0]().map(group => ({
        id: group.id,
        name: group.name,
        memberPaths: group.members.map(member => member.memberPath),
        pending: saved.hasPending(group.id),
        syncing: saved.isSyncing(group.id)
      })) ?? []
  )
  // The dialogs are closed most of the time, and work nothing out then.
  const picker = createMemo(() => host.featureGroups?.snapshot(), { lazy: true })
  const vanillaImport = createMemo(() => host.vanillaImport?.snapshot(), { lazy: true })
  const duplicate = createMemo(() => host.duplicateFeature?.snapshot(), { lazy: true })
  const state: ExplorerSnapshot = {
    get revision() {
      return revision[0]()
    },
    get projectKey() {
      return host.projectKey ?? null
    },
    get projectName() {
      return host.projectName ?? 'File Explorer'
    },
    get hasProject() {
      return !!host.fs
    },
    get rows() {
      return tree.rows()
    },
    get loading() {
      return tree.loading[0]()
    },
    get pending() {
      return actions.pending[0]()
    },
    get error() {
      return error[0]()
    },
    filter: {
      get query() {
        return tree.filterInput[0]()
      },
      get active() {
        return tree.isFiltering()
      },
      get loading() {
        return tree.filterLoading[0]()
      },
      get count() {
        return tree.filterMatchCount[0]()
      },
      get capped() {
        return tree.filterMatchCount[0]() >= 5000
      }
    },
    get inlineEdit() {
      return inlineEdit()
    },
    get featureGroupPicker() {
      return picker()
    },
    get vanillaImport() {
      return vanillaImport()
    },
    get featureDuplicate() {
      return duplicate()
    },
    get deleteDialog() {
      return actions.deleteDialog()
    },
    trash: {
      get open() {
        return actions.trashOpen[0]()
      },
      get entries() {
        return actions.trashEntries[0]()
      },
      get error() {
        return actions.trashError[0]()
      },
      get pending() {
        return actions.pending[0]()
      },
      get retentionDays() {
        return preferenceSnapshot().trashRetentionDays
      }
    },
    resolveIcon,
    get decorations() {
      return decorations()
    },
    get revealRequest() {
      return revealRequest[0]()
    },
    openEditors: {
      get rows() {
        return openEditorRows()
      },
      get dirtyCount() {
        return dirtyEditors()
      }
    },
    savedGroups: {
      get available() {
        return !!saved
      },
      get rows() {
        return savedRows()
      },
      get loading() {
        return saved?.loading[0]() ?? false
      },
      get error() {
        return saved?.error[0]() ?? null
      },
      get pendingId() {
        return savedPending[0]()
      },
      get rename() {
        return savedRename[0]()
      },
      get syncMode() {
        return saved?.syncMode() ?? 'live'
      }
    }
  }

  function entry(key: string | null): FileTreeEntry | null {
    const row = findRow(tree.rows(), key)
    return row?.type === 'entry' ? row : null
  }
  function entries(keys: readonly string[]): FileTreeEntry[] {
    const found: FileTreeEntry[] = []
    if (!keys.length) return found
    const selected = new Set(keys)
    const rows = tree.rows()
    for (let index = 0; index < rows.length && found.length < selected.size; index++) {
      const row = rows[index]!
      if (row.type === 'entry' && selected.has(row.key)) found.push(row)
    }
    return found
  }
  function editorKey(editor: SidebarOpenEditor) {
    return `${editor.groupId}:${editor.tabId}`
  }
  function editorsIn(key: string | null, selected: readonly string[]): SidebarOpenEditor[] {
    if (!key) return []
    const row = openEditorRows().find(item => item.key === key)
    if (!row) return []
    if (row.type === 'group')
      return host.openEditors.filter(editor => editor.groupId === row.groupId)
    const targets = host.openEditors.filter(editor => selected.includes(editorKey(editor)))
    return targets.some(editor => editorKey(editor) === key)
      ? targets
      : host.openEditors.filter(editor => editorKey(editor) === key)
  }
  /** Prepared menus retain their project and use monotonically increasing callback IDs. */
  function prepareMenu(sections: IdeMenuSections, stillValid?: () => boolean): ExplorerMenuGroups {
    if (disposed()) return []
    menuActions.clear()
    const owner = host.captureProjectOperation()
    const admitted = acceptedRevision
    const started = beginExplorerMenu(life)
    life = started.life
    const token = started.token
    function map(groups: IdeMenuSections, prefix: string): ExplorerMenuItem[][] {
      return groups
        .map((group, groupIndex) =>
          group.flatMap((item, index) => {
            if (item.type === 'separator') return []
            const id = `${prefix}:${groupIndex}:${index}`
            if (item.onSelect && !item.disabled)
              menuActions.set(id, () => {
                if (
                  disposed() ||
                  admitted !== acceptedRevision ||
                  !life.menuGate.isCurrent(token) ||
                  (owner && !owner.isCurrent()) ||
                  (stillValid && !stillValid())
                )
                  return
                return item.onSelect?.()
              })
            return [
              {
                id,
                label: item.label ?? '',
                description: item.description,
                icon: item.icon,
                disabled: item.disabled,
                checked: item.checked,
                color: item.color,
                type: item.type,
                kbds: item.kbds ? [...item.kbds] : undefined,
                quick: item.quick,
                children: item.children ? map(item.children, id) : undefined
              }
            ]
          })
        )
        .filter(group => group.length)
    }
    return map(sections, `explorer:${token}`)
  }
  async function revealPath(path: string, focus: boolean, align: 'auto' | 'center' | 'start') {
    if (!path || disposed()) return
    const owner = host.captureProjectOperation()
    if (!owner || (!focus && tree.isFiltering())) return
    if (focus) tree.filterInput[1]('')
    // Reserve the reveal before loading. A later request can finish first.
    const { token } = beginExplorerReveal(life)
    await owner.run(() => tree.expandAncestors(path))
    if (!disposed() && owner.isCurrent()) reveal(path, focus, align, token)
  }
  async function withSavedAction(
    group: SavedTabGroup,
    operation: () => unknown | Promise<unknown>,
    title: string
  ) {
    const owner = host.captureProjectOperation()
    if (
      disposed() ||
      !saved ||
      !owner ||
      acceptedSavedPending ||
      saved.loading[0]() ||
      !currentSavedGroups().includes(group)
    )
      return
    const reservation = Symbol('saved-group-action')
    const started = beginExplorerSavedAction(life)
    life = started.life
    const request = started.token
    activeSavedGroup = group
    acceptedSavedPending = reservation
    savedPending[1](() => group.id)
    try {
      const result = await operation()
      if (
        !disposed() &&
        life.savedGate.isCurrent(request) &&
        owner.isCurrent() &&
        !result &&
        saved.error[0]()
      )
        report(saved.error[0](), title)
    } catch (cause) {
      if (!disposed() && life.savedGate.isCurrent(request) && owner.isCurrent())
        report(cause, title)
    } finally {
      if (life.savedGate.isCurrent(request) && acceptedSavedPending === reservation) {
        acceptedSavedPending = null
        activeSavedGroup = null
        savedPending[1](null)
      }
    }
  }
  function resetSaved() {
    life.savedGate.bump()
    acceptedSavedPending = null
    activeSavedGroup = null
    acceptedSavedRename = null
    savedPending[1](() => null)
    savedRename[1](() => null)
    savedRenameOwner = null
  }
  /** Reported by the mounted view; empty when it has no focused row. */
  let createTarget = ''
  const clipboardRows =
    createSignal<Parameters<ExplorerCommands['setExplorerClipboardRows']>[0]>(null)
  function clipboardSubjects() {
    const rows = clipboardRows[0]()
    const focused = entry(rows?.focused ?? null)
    const selected = rows ? entries(rows.selected) : []
    return { focused, subjects: selected.length ? selected : focused ? [focused] : [] }
  }
  const editCommands = {
    copy: () => safely(() => actions.setClipboard(clipboardSubjects().subjects, 'copy')),
    cut: () => safely(() => actions.setClipboard(clipboardSubjects().subjects, 'cut')),
    paste: () => safely(() => actions.paste(clipboardSubjects().focused))
  }
  createEffect(
    () => {
      if (!clipboardRows[0]()) return null
      const { focused, subjects } = clipboardSubjects()
      return { canCopy: subjects.length > 0, canPaste: actions.canPasteInto(focused) }
    },
    available => {
      // The host's setter may return the target, which Solid would take for the effect's cleanup.
      host.setClipboardTarget?.(available && { ...available, ...editCommands })
    }
  )
  const commands: ExplorerCommands = {
    setExplorerFilter: query => {
      if (!disposed()) tree.filterInput[1](() => query)
    },
    openExplorerEntry: (key, options = {}) =>
      safely(() => {
        const target = entry(key)
        if (!target || tree.renamingPath[0]() === target.path) return
        if (target.kind === 'directory') {
          if (!options.repeat) tree.toggle(target.path)
        } else
          return host.openFile(target.path, {
            preview: !options.pinned,
            side: options.side ?? false,
            // Previewing keeps the tree focused, so its shortcuts still act on the selected rows.
            preserveFocus: !options.pinned && !options.side
          })
      }),
    renameExplorerEntry: key =>
      safely(() => {
        const target = entry(key)
        if (target) actions.startRename(target)
      }),
    expandExplorerEntry: key =>
      safely(() => {
        const index = tree.rows().findIndex(row => row.key === key)
        const row = tree.rows()[index]
        if (row?.type !== 'entry' || row.kind !== 'directory') return
        if (!row.expanded) return tree.toggle(row.path)
        const child = tree.rows()[index + 1]
        if (child?.type === 'entry' && child.depth > row.depth) reveal(child.key)
      }),
    revealExplorerEntry: key =>
      safely(() => {
        // Pack chips remain visible even if the filtered tree omits the pack.
        const root = tree.children[0]()
          .get('')
          ?.find(item => item.path === key)
        if (root?.kind !== 'directory') return
        tree.filterInput[1]('')
        // The root row is ready before its children. A slow listing must not steal focus later.
        reveal(key, true, 'start')
        if (!tree.expanded[0]().has(key)) return tree.expand(key)
      }),
    collapseExplorerEntry: key =>
      safely(() => {
        const row = tree.rows().find(item => item.key === key)
        if (row?.type !== 'entry') return
        if (row.kind === 'directory' && row.expanded) tree.toggle(row.path)
        else {
          const parent = parentPath(row.path)
          if (parent) reveal(parent)
        }
      }),
    setExplorerCreateTarget: directory => {
      createTarget = directory
    },
    setExplorerClipboardRows: rows => {
      if (!disposed()) clipboardRows[1](() => rows)
    },
    createExplorerEntry: (kind, directory = '') =>
      safely(() => actions.startCreate(kind, directory)),
    refreshExplorer: () =>
      safely(async () => {
        error[1](() => null)
        await tree.refresh()
      }),
    collapseExplorer: () => {
      if (!disposed()) tree.collapseAll()
    },
    setExplorerInput: value => {
      if (!disposed()) actions.inputValue[1](() => value)
    },
    commitExplorerInput: () =>
      safely(() => (tree.pendingCreate[0]() ? actions.commitCreate() : actions.commitRename())),
    cancelExplorerInput: () => {
      if (!disposed()) actions.cancelInput()
    },
    setExplorerDeleteOpen: open => {
      if (!disposed()) actions.setDeleteOpen(open)
    },
    setExplorerDeleteConnected: (checked, path) => {
      if (!disposed()) actions.setDeleteConnected(checked, path)
    },
    chooseExplorerFeatureGroup: key => safely(() => host.featureGroups?.choose(key)),
    closeExplorerFeatureGroup: () => {
      if (!disposed()) host.featureGroups?.close()
    },
    confirmExplorerDelete: () => safely(() => actions.confirmDelete()),
    closeVanillaImport: () => {
      if (!disposed()) host.vanillaImport?.close()
    },
    requestVanillaPacks: () => {
      if (!disposed()) void host.vanillaImport?.requestPacks()
    },
    retryVanillaImport: () => {
      if (!disposed()) host.vanillaImport?.retry()
    },
    selectVanillaImport: path => {
      if (!disposed()) host.vanillaImport?.select(path)
    },
    backVanillaImport: () => {
      if (!disposed()) host.vanillaImport?.back()
    },
    setVanillaImportOverwrite: value => {
      if (!disposed()) host.vanillaImport?.setOverwrite(value)
    },
    confirmVanillaImport: () => safely(() => host.vanillaImport?.confirm()),
    closeFeatureDuplicate: () => {
      if (!disposed()) host.duplicateFeature?.close()
    },
    confirmFeatureDuplicate: input => safely(() => host.duplicateFeature?.confirm(input)),
    setExplorerTrashOpen: open => {
      if (!disposed()) actions.setTrashOpen(open)
    },
    refreshExplorerTrash: () => safely(() => actions.refreshTrash()),
    restoreExplorerTrash: (id, path) => safely(() => actions.restoreTrash(id, path)),
    purgeExplorerTrash: id => safely(() => actions.purgeTrash(id)),
    emptyExplorerTrash: () => safely(() => actions.emptyTrash()),
    explorerKeydown: (event, focused, selected) =>
      safely(() => actions.onKeydown(event, entry(focused), entries(selected))),
    prepareExplorerMenu: (key, selected) => {
      if (disposed()) return []
      const target = entry(key)
      const sections = actions.contextMenu(target, entries(selected))
      const files =
        host.pickImportFiles && (!target || target.kind === 'directory')
          ? [
              {
                label: 'Files…',
                icon: 'i-lucide-file-input',
                onSelect: () => host.pickImportFiles?.(target?.path || undefined)
              }
            ]
          : []
      const vanilla = host.vanillaImport
        ? [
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
          ]
        : []
      // Imports land in a folder, so they sit with its New… items; files don't offer them.
      if (host.fs && target?.kind !== 'file' && sections[0] && (files.length || vanilla.length))
        sections[0].push({
          label: 'Import',
          icon: 'i-lucide-import',
          children: [files, vanilla].filter(group => group.length)
        })
      return prepareMenu(sections)
    },
    runExplorerMenuItem: id => safely(() => menuActions.get(id)?.()),
    beginExplorerDrag: (key, selected) => {
      const target = entry(key)
      const owner = host.captureProjectOperation()
      if (disposed() || !target || !owner) return null
      const paths = selected.includes(key)
        ? entries(selected).map(item => item.path)
        : [target.path]
      dragging = { revision: revision[0](), owner, paths }
      return { path: target.path, entryKind: target.kind, paths }
    },
    endExplorerDrag: () => {
      dragging = null
    },
    moveExplorerEntries: (paths, directory) =>
      safely(() => {
        if (
          !dragging ||
          dragging.revision !== revision[0]() ||
          !dragging.owner.isCurrent() ||
          paths.some(path => !dragging!.paths.includes(path))
        )
          return
        return actions.move(paths, directory)
      }),
    importExplorerFiles: (files, directory) =>
      safely(() =>
        host.importFiles
          ? host.importFiles(files, directory)
          : actions.importFiles(files, directory)
      ),
    openExplorerEditor: key =>
      safely(() => {
        const editor = host.openEditors.find(item => editorKey(item) === key)
        if (editor) host.activateEditor(editor.groupId, editor.tabId)
      }),
    closeExplorerEditors: keys =>
      safely(() => {
        const targets = new Set(keys)
        host.closeEditors(
          host.openEditors.filter(
            editor => targets.has(editorKey(editor)) || targets.has(`group:${editor.groupId}`)
          )
        )
      }),
    prepareOpenEditorsMenu: (key, selected) => {
      if (disposed()) return []
      const targets = editorsIn(key, selected)
      if (!targets.length) return prepareMenu([])
      const single = targets.length === 1 ? targets[0]! : null
      const others = host.openEditors.filter(
        editor => !targets.includes(editor) && (!single || editor.groupId === single.groupId)
      )
      return prepareMenu([
        [
          {
            label: targets.length > 1 ? `Close ${targets.length} Editors` : 'Close',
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
        ],
        ...(single
          ? [
              [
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
              ]
            ]
          : [])
      ])
    },
    openSavedExplorerGroup: id => {
      const group = currentSavedGroups().find(item => item.id === id)
      if (group) void withSavedAction(group, () => saved?.open(id), 'Could not open saved group')
    },
    prepareSavedExplorerGroupMenu: id => {
      if (disposed()) return []
      const group = currentSavedGroups().find(item => item.id === id)
      if (!group || !saved) return prepareMenu([])
      const disabled = !!acceptedSavedPending || saved.loading[0]()
      return prepareMenu(
        [
          [
            {
              label: 'Open Group',
              icon: 'i-lucide-panel-top',
              disabled,
              onSelect: () =>
                withSavedAction(group, () => saved.open(group.id), 'Could not open saved group')
            },
            {
              label: 'Rename Saved Group',
              icon: 'i-lucide-pencil',
              disabled,
              onSelect: () => {
                savedRenameOwner = host.captureProjectOperation()
                acceptedSavedRename = group
                savedRename[1](() => group)
              }
            },
            {
              label: 'Save Tab Group',
              icon: 'i-lucide-bookmark-plus',
              disabled: disabled || saved.syncMode() !== 'manual' || saved.isSyncing(group.id),
              onSelect: () =>
                withSavedAction(group, () => saved.syncSaved(group.id), 'Could not save tab group')
            }
          ],
          [
            {
              label: 'Remove Saved Group',
              icon: 'i-lucide-bookmark-minus',
              disabled,
              onSelect: () =>
                withSavedAction(group, () => saved.remove(group.id), 'Could not remove saved group')
            }
          ]
        ],
        () => currentSavedGroups().includes(group)
      )
    },
    setSavedExplorerRenameOpen: open => {
      if (!open && !disposed()) {
        acceptedSavedRename = null
        savedRename[1](null)
        savedRenameOwner = null
      }
    },
    renameSavedExplorerGroup: name => {
      const group = acceptedSavedRename
      acceptedSavedRename = null
      const owner = savedRenameOwner
      savedRename[1](() => null)
      savedRenameOwner = null
      if (group && owner?.isCurrent())
        void withSavedAction(
          group,
          () => saved?.rename(group.id, name),
          'Could not rename saved group'
        )
    },
    refreshSavedExplorerGroups: () => safely(() => saved?.reload())
  }

  createEffect(
    () => [host.readProject?.(), host.fs, host.projectKey, options.ownerRevision?.()] as const,
    (next, previous) => {
      if (previous && next.every((value, index) => value === previous[index])) return
      revision[1](++acceptedRevision)
      error[1](null)
      revealRequest[1](null)
      menuActions.clear()
      actions.cancelInput()
      actions.setDeleteOpen(false)
      actions.setTrashOpen(false)
      resetSaved()
      life.menuGate.bump()
      dragging = null
      let sweepTimer: ReturnType<typeof setTimeout> | undefined
      onCleanup(() => {
        if (sweepTimer !== undefined) clearTimeout(sweepTimer)
      })
      untrack(() => {
        safely(() => {
          void tree.initialize().then(() => {
            markStartup(STARTUP_MARKS.explorerReady)
          })
        })
      })
      // Defer expired-trash sweeping off the initial project-open I/O burst.
      sweepTimer = setTimeout(() => {
        sweepTimer = undefined
        untrack(() => safely(() => actions.sweepTrash()))
      }, 1500)
    }
  )
  createEffect(
    () => host.refreshRevision,
    () => untrack(() => safely(() => tree.refresh())),
    { defer: true }
  )
  createEffect(
    active,
    ({ path, requests: before }) => {
      if (path && before === requests) untrack(() => safely(() => revealPath(path, false, 'auto')))
    },
    { defer: true }
  )
  createEffect(
    () => host.revealRequest,
    request => {
      requests++
      if (request) untrack(() => safely(() => revealPath(request.path, true, 'center')))
    },
    { defer: true }
  )
  createEffect(
    () => host.focusRequest,
    request => {
      if (request?.pane === 'explorer') {
        requests++
        const started = beginExplorerReveal(life)
        life = started.life
        revealRequest[1]({ serial: started.token, key: null, focus: true, align: 'auto' })
      }
    },
    { defer: true }
  )
  createEffect(
    () => host.createRequest,
    request => {
      if (request)
        untrack(() =>
          safely(() =>
            actions.startCreate(request.kind, createTarget || parentPath(host.activePath ?? ''))
          )
        )
    },
    { defer: true }
  )
  if (saved)
    createEffect(
      saved.list[0],
      () => {
        if (
          (activeSavedGroup && !currentSavedGroups().includes(activeSavedGroup)) ||
          (acceptedSavedRename && !currentSavedGroups().includes(acceptedSavedRename))
        )
          resetSaved()
      },
      { defer: true }
    )
  onCleanup(() => {
    life = disposeExplorerBridge(life)
    host.setClipboardTarget?.(null)
    menuActions.clear()
    resetSaved()
    actions.cancelInput()
    actions.setDeleteOpen(false)
    actions.setTrashOpen(false)
    tree.dispose()
    dragging = null
  })
  return { state, commands }
}
