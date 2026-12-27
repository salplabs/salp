import { mapConcurrent } from '@salpland/task-queue'
import { taskProgress } from '~/shared/taskProgress'
import { isOperationRetired } from '@salpland/ide-core/workspace'
import { createMemo, createSignal, getOwner, onCleanup } from '@solidjs/signals'

import {
  isProjectPathEqualOrUnder,
  joinProjectPath,
  moveTargetPath,
  listProjectTrash,
  restoreProjectTrash,
  purgeProjectTrash,
  purgeExpiredProjectTrash,
  type ProjectTrashEntry
} from '@salpland/ide-runtime/browser/shell'
import type { SidebarHost, SidebarProjectOperation } from '~/shared/sidebarHost'
import type { IdeMenuItem, IdeMenuSections } from '~/utils/contextMenu'
import { displayKeybindParts, type ActionKeybind } from '~/utils/actions'
import { bedrockFileType } from '~/utils/bedrockFileTypes'
import { createFileOpenActions } from '~/shared/fileOpeners'
import { listIdeFileOpeners } from '~/workbench/editor/ideComposition'
import {
  extensionFileActions,
  extensionFileOpeners,
  runExtensionFileAction
} from '~/extensions/uiFileContributions'
import { projectFormatter } from '~/utils/projectFormatting'
import { initialFileContents } from '~/workbench/editor/fileCreation'
import { splitTextureFileName, textureCreateTargetForPath } from '~/shared/assets/textureCreation'
import {
  nextAvailableCopyPath,
  copyName,
  targetDirectoryFor,
  useExplorerClipboard,
  type ExplorerClipboardItem,
  type ExplorerClipboardStore
} from '~/utils/explorerClipboard'
import { hasAltModifier, isMacPlatform, normalizeKeyboardShortcut } from '~/utils/keyboard'
import { preferenceSnapshot } from '~/utils/idePreferences'
import { treeRenameKey, writeClipboardText } from '@salpland/ui'
import {
  ancestorPaths,
  baseName,
  parentPath,
  renamedFileName,
  validateEntryName,
  type FileTreeEntry
} from '~/utils/fileTree'
import type { NotificationSink } from '~/utils/notifications'
import type { useExplorerTree } from './useExplorerTree'

type Tree = ReturnType<typeof useExplorerTree>

const kb = (bind: ActionKeybind) => displayKeybindParts(bind)

/** Drop nested entries whose ancestor is also part of the selection. */
function topLevelEntries<T extends { path: string }>(entries: readonly T[]): T[] {
  const paths = new Set(entries.map(entry => entry.path))
  return entries.filter(entry => !ancestorPaths(entry.path).some(ancestor => paths.has(ancestor)))
}

export function useExplorerCommands(options: {
  host: SidebarHost
  tree: Tree
  toast: NotificationSink
  clipboardStore?: ExplorerClipboardStore
  /** Select + scroll to a path once it is visible. */
  reveal: (path: string, focus?: boolean) => void
}) {
  const { host, tree, toast } = options
  const clipboard = useExplorerClipboard(
    () => host.projectKey ?? host.projectName ?? 'salp-project',
    options.clipboardStore
  )
  const inputValue = createSignal('')
  const pending = createSignal(false)
  let active = true
  let deleteIntent = 0
  let deleting: symbol | null = null
  const emptyDelete = {
    selected: [] as FileTreeEntry[],
    connected: [] as FileTreeEntry[],
    selectedConnectedPaths: new Set<string>(),
    loading: false,
    error: null as string | null
  }
  let acceptedDelete = emptyDelete
  const [deleteSelection, publishDelete] = createSignal(emptyDelete)
  function setDeleteSelection(next: typeof emptyDelete) {
    acceptedDelete = next
    publishDelete(next)
  }
  const deleteDialog = createMemo(() => {
    const { selected, connected, selectedConnectedPaths, loading, error } = deleteSelection()
    return {
      open: selected.length > 0,
      targets: selected,
      connected,
      selectedConnectedPaths,
      loading,
      error,
      pending: pending[0]()
    }
  })
  const trashOpen = createSignal(false)
  const trashEntries = createSignal<ProjectTrashEntry[]>([])
  const trashError = createSignal<string | null>(null)
  let trashOwner: SidebarProjectOperation | null = null
  let acceptedTrashEntries: ProjectTrashEntry[] = []
  let trashVisible = false
  let trashWriting = false
  let trashIntent = 0
  let trashRequest = 0
  function setTrashOpen(open: boolean) {
    if (!active) return
    trashVisible = open
    trashOpen[1](() => open)
    if (!open) {
      trashIntent++
      trashOwner = null
      acceptedTrashEntries = []
      trashRequest++
      trashEntries[1](() => [])
      trashError[1](() => null)
    } else {
      void sweepTrash()
      void refreshTrash()
    }
  }
  async function refreshTrash() {
    if (!active || !trashVisible) return
    const owner = host.captureProjectOperation()
    if (!owner) return
    trashOwner = owner
    acceptedTrashEntries = []
    const intent = trashIntent,
      request = ++trashRequest
    const isCurrent = () => active && trashVisible && intent === trashIntent && owner.isCurrent()
    try {
      const listing = await listProjectTrash(owner.fs, { isCurrent })
      if (request !== trashRequest || !isCurrent()) return
      acceptedTrashEntries = listing.entries
      trashEntries[1](() => listing.entries)
      trashError[1](() => (listing.problems.length ? listing.problems.join('\n') : null))
    } catch (error) {
      if (request === trashRequest && isCurrent())
        trashError[1](() => (error instanceof Error ? error.message : String(error)))
    }
  }
  async function restoreTrash(id: string, to?: string) {
    const owner = trashOwner,
      fs = host.fs,
      intent = trashIntent
    const entry = acceptedTrashEntries.find(entry => entry.id === id)
    const isCurrent = () => active && trashVisible && intent === trashIntent && !!owner?.isCurrent()
    if (trashWriting || !isCurrent() || !owner || !fs || !entry) return
    const path = to ?? entry.path
    const draftMessage =
      'Close editors at the restore destination before restoring; their drafts will be preserved.'
    const hasDestinationEditor = () =>
      host.openEditors.some(editor => isProjectPathEqualOrUnder(editor.path, path))
    if (hasDestinationEditor()) {
      trashError[1](() => draftMessage)
      return
    }
    trashWriting = true
    const finish = beginPending()
    const task = taskProgress.start({
      label: 'Restore from Trash',
      icon: 'undo',
      detail: entry.path
    })
    try {
      const restored = await owner.runWrite(() =>
        restoreProjectTrash(owner.fs, id, {
          to: path,
          scope: fs,
          isCurrent,
          publish: async restored => {
            task.update({ detail: `Refreshing ${restored}` })
            // Publish admitted disk effects through the captured project before
            // releasing its recovery copy, even if publication itself fails.
            if (hasDestinationEditor()) throw new Error(draftMessage)
            await owner.run(() =>
              host.notifyMutation({
                kind: 'copy',
                path: entry.path,
                to: restored,
                requirePublication: true
              })
            )
            await owner.run(() => tree.refreshDirectories([parentPath(restored)]))
          }
        })
      )
      if (!isCurrent()) return
      options.reveal(restored, true)
      await refreshTrash()
    } catch (error) {
      if (owner.isCurrent()) task.fail(error)
      if (owner.isCurrent())
        await owner.run(() => tree.refreshDirectories([parentPath(path)])).catch(() => {})
      if (isCurrent()) trashError[1](() => (error instanceof Error ? error.message : String(error)))
    } finally {
      task.finish()
      trashWriting = false
      finish()
    }
  }
  async function purgeTrash(id: string) {
    const owner = trashOwner,
      fs = host.fs,
      intent = trashIntent
    const isCurrent = () => active && trashVisible && intent === trashIntent && !!owner?.isCurrent()
    if (
      trashWriting ||
      !isCurrent() ||
      !owner ||
      !fs ||
      !acceptedTrashEntries.some(entry => entry.id === id)
    )
      return
    trashWriting = true
    const finish = beginPending()
    const task = taskProgress.start({
      label: 'Delete Trash item',
      icon: 'trash-2',
      detail: acceptedTrashEntries.find(entry => entry.id === id)?.path
    })
    try {
      await owner.runWrite(() => purgeProjectTrash(owner.fs, id, { scope: fs, isCurrent }))
      if (isCurrent()) await refreshTrash()
    } catch (error) {
      if (owner.isCurrent()) task.fail(error)
      if (isCurrent()) trashError[1](() => (error instanceof Error ? error.message : String(error)))
    } finally {
      task.finish()
      trashWriting = false
      finish()
    }
  }
  async function emptyTrash() {
    const owner = trashOwner,
      fs = host.fs,
      intent = trashIntent
    const isCurrent = () => active && trashVisible && intent === trashIntent && !!owner?.isCurrent()
    if (trashWriting || !isCurrent() || !owner || !fs) return
    const ids = acceptedTrashEntries.map(entry => entry.id)
    trashWriting = true
    const finish = beginPending()
    const task = taskProgress.start({
      label: 'Empty Trash',
      icon: 'trash-2',
      completed: 0,
      total: ids.length
    })
    let completed = 0
    try {
      for (const id of ids) {
        if (!isCurrent()) break
        task.update({ detail: acceptedTrashEntries.find(entry => entry.id === id)?.path })
        await owner.runWrite(() => purgeProjectTrash(owner.fs, id, { scope: fs, isCurrent }))
        task.update({ completed: ++completed })
      }
      if (isCurrent()) await refreshTrash()
    } catch (error) {
      if (owner.isCurrent()) task.fail(error)
      if (isCurrent()) {
        trashError[1](() => (error instanceof Error ? error.message : String(error)))
        await refreshTrash()
      }
    } finally {
      task.finish()
      trashWriting = false
      finish()
    }
  }
  /** Apply the Project Trash retention preference; failures are retried by the next sweep. */
  async function sweepTrash() {
    const days = preferenceSnapshot().trashRetentionDays
    const owner = active && days > 0 ? host.captureProjectOperation() : null
    const fs = host.fs
    if (!owner || !fs) return
    try {
      const purged = await owner.runWrite(() =>
        purgeExpiredProjectTrash(owner.fs, days, {
          scope: fs,
          isCurrent: () => active && owner.isCurrent()
        })
      )
      if (purged && active && trashVisible && owner.isCurrent()) await refreshTrash()
    } catch {
      /* stale project or storage busy */
    }
  }
  function setDeleteOpen(open: boolean) {
    if (!open) {
      deleteIntent++
      deleteOwner = null
      setDeleteSelection(emptyDelete)
    }
  }
  if (getOwner())
    onCleanup(() => {
      setDeleteOpen(false)
      setTrashOpen(false)
      active = false
    })
  const cutPaths = createMemo(() => {
    const value = clipboard.current()
    return value?.operation === 'cut' ? new Set(value.items.map(item => item.path)) : null
  })

  function reportError(title: string, err: unknown) {
    toast.add({
      title,
      description: err instanceof Error ? err.message : String(err),
      color: 'error',
      icon: 'i-lucide-triangle-alert'
    })
  }

  function reportOperationError(operation: SidebarProjectOperation, title: string, err: unknown) {
    if (operation.isCurrent()) reportError(title, err)
    else if (!isOperationRetired(err)) console.error(`[salp] ${title} in retired project`, err)
  }

  // ── Inline create / rename ────────────────────────────────────────────

  let inputOwner: SidebarProjectOperation | null = null
  let inputRequest = 0
  let deleteOwner: SidebarProjectOperation | null = null
  let pendingRequest = 0
  function beginPending() {
    const request = ++pendingRequest
    pending[1](() => true)
    return () => {
      if (request === pendingRequest) pending[1](() => false)
    }
  }

  async function startCreate(kind: 'file' | 'directory', parent = '') {
    const operation = host.captureProjectOperation()
    if (!operation) return
    const request = ++inputRequest
    inputOwner = operation
    tree.renamingPath[1](() => null)
    tree.filterInput[1](() => '')
    try {
      if (parent) await operation.run(() => tree.expand(parent))
      if (request !== inputRequest || !operation.isCurrent()) return
      inputValue[1](() => '')
      tree.pendingCreate[1](() => ({ parent, kind }))
    } catch (error) {
      if (operation.isCurrent()) reportError('Could not create file or folder', error)
    }
  }

  const renameInput = (from: string, value: string) =>
    tree.findEntry(from)?.kind === 'file' ? renamedFileName(value, baseName(from)) : value

  const inputMessage = createMemo(() => {
    const create = tree.pendingCreate[0]()
    if (create) {
      return inputValue[0]()
        ? validateEntryName(inputValue[0](), tree.siblingNames(create.parent))
        : null
    }
    const renaming = tree.renamingPath[0]()
    if (renaming) {
      return validateEntryName(
        renameInput(renaming, inputValue[0]()),
        tree.siblingNames(parentPath(renaming)),
        baseName(renaming)
      )
    }
    return null
  })

  function cancelInput() {
    inputRequest++
    inputOwner = null
    tree.pendingCreate[1](() => null)
    tree.renamingPath[1](() => null)
  }

  async function ensureDirectories(
    operation: SidebarProjectOperation,
    path: string
  ): Promise<string[]> {
    const created: string[] = []
    for (const directory of ancestorPaths(path)) {
      if (await operation.fs.exists(directory)) continue
      await operation.fs.createDirectory(directory)
      await operation.run(() => host.notifyMutation({ kind: 'mkdir', path: directory }))
      created.push(directory)
    }
    return created
  }

  /** Where `directory` creates structures: itself or its pack's structures folder, else null. */
  function structureDirectoryFor(directory: string): string | null {
    const behaviorPack = host.packRoots.behaviorPack ?? 'BP'
    const structures = joinProjectPath(behaviorPack, 'structures')
    if (isProjectPathEqualOrUnder(directory, structures)) return directory
    return directory === behaviorPack ? structures : null
  }

  /** Images and structures need a size first, so their dialog creates them; false for other files. */
  async function openCreateDialog(
    operation: SidebarProjectOperation,
    parent: string,
    typed: string
  ): Promise<boolean> {
    const path = joinProjectPath(parent, typed)
    const name = baseName(path)
    const texture = splitTextureFileName(name)
    if (texture) {
      host.createTexture({
        ...textureCreateTargetForPath(path, 'file', host.packRoots),
        name: texture.stem,
        extension: texture.extension
      })
      return true
    }
    if (!/\.mcstructure$/i.test(name)) return false
    let directory = structureDirectoryFor(parentPath(path))
    if (directory === null) {
      // Minecraft only loads structures from this folder, so a name typed elsewhere goes there,
      // along with the folders typed in front of it.
      const behaviorPack = host.packRoots.behaviorPack ?? 'BP'
      if (!(await operation.fs.exists(behaviorPack)))
        throw new Error('Structures belong in a behavior pack, and this project has none.')
      const folders = parentPath(joinProjectPath(typed))
      directory = joinProjectPath(
        behaviorPack,
        'structures',
        folders.startsWith(`${behaviorPack}/`) ? folders.slice(behaviorPack.length + 1) : folders
      )
    }
    // The dialog has no name field to resolve a conflict with.
    const target = joinProjectPath(directory, name)
    if (target !== path && (await operation.fs.exists(target)))
      throw new Error(`“${target}” already exists.`)
    operation.assertCurrent()
    host.createStructure(directory, name.replace(/\.mcstructure$/i, ''))
    return true
  }

  async function commitCreate() {
    const create = tree.pendingCreate[0]()
    const operation = inputOwner
    const name = inputValue[0]().trim()
    cancelInput()
    if (
      !operation?.isCurrent() ||
      !create ||
      !name ||
      validateEntryName(name, tree.siblingNames(create.parent))?.severity === 'error'
    )
      return
    const path = joinProjectPath(create.parent, name)
    const finish = beginPending()
    try {
      if (await operation.fs.exists(path)) throw new Error(`“${path}” already exists.`)
      operation.assertCurrent()
      if (create.kind === 'file' && (await openCreateDialog(operation, create.parent, name))) return
      const created = await ensureDirectories(operation, path)
      if (create.kind === 'directory') {
        await operation.fs.createDirectory(path)
        await operation.run(() => host.notifyMutation({ kind: 'mkdir', path }))
      } else {
        const contents = initialFileContents(path)
        await operation.fs.createFile(path, await projectFormatter(operation.fs)(path, contents))
        await operation.run(() => host.notifyMutation({ kind: 'create', path }))
      }
      await operation.run(() =>
        tree.refreshDirectories([create.parent, ...created.map(parentPath), ...created])
      )
      await operation.run(() => tree.expandAncestors(path))
      if (create.kind === 'directory') await operation.run(() => tree.expand(path))
      operation.assertCurrent()
      options.reveal(path, true)
      if (create.kind === 'file') await operation.run(() => host.openFile(path, { preview: false }))
    } catch (err) {
      reportOperationError(
        operation,
        create.kind === 'directory' ? 'Could not create folder' : 'Could not create file',
        err
      )
    } finally {
      finish()
    }
  }

  function startRename(entry: FileTreeEntry) {
    const operation = host.captureProjectOperation()
    if (!operation) return
    inputRequest++
    inputOwner = operation
    tree.pendingCreate[1](() => null)
    inputValue[1](() => entry.name)
    tree.renamingPath[1](() => entry.path)
  }

  async function commitRename() {
    const from = tree.renamingPath[0]()
    const operation = inputOwner
    const name = from ? renameInput(from, inputValue[0]()).trim() : ''
    cancelInput()
    if (!operation?.isCurrent() || !from || !name || name === baseName(from)) return
    const to = joinProjectPath(parentPath(from), name)
    if (
      validateEntryName(name, tree.siblingNames(parentPath(from)), baseName(from))?.severity ===
      'error'
    )
      return
    const entry = tree.findEntry(from)
    const finish = beginPending()
    try {
      await operation.runWrite(() => host.applyMutation({ kind: 'rename', path: from, to }))
      operation.assertCurrent()
      if (entry?.kind === 'directory') tree.remapExpanded(from, to)
      await operation.run(() => tree.refreshDirectories([parentPath(from), parentPath(to)]))
      options.reveal(to, true)
    } catch (err) {
      reportOperationError(operation, 'Rename failed', err)
    } finally {
      finish()
    }
  }

  // ── Delete ────────────────────────────────────────────────────────────

  async function requestDelete(entries: readonly FileTreeEntry[]) {
    const operation = host.captureProjectOperation()
    if (!active || !operation || entries.length === 0) return
    const intent = ++deleteIntent
    deleteOwner = operation
    const selected = topLevelEntries(entries)
    const files = entries.filter(entry => entry.kind === 'file').map(entry => entry.path)
    const features = host.featureGroups
    setDeleteSelection({ ...emptyDelete, selected, loading: !!features && files.length > 0 })
    if (!features || !files.length) return

    const isCurrent = () => active && intent === deleteIntent && operation.isCurrent()
    try {
      const members = await operation.run(() => features.seedMembers(files))
      if (!isCurrent()) return
      const additional = [...new Set(members)].filter(
        path => !selected.some(entry => isProjectPathEqualOrUnder(path, entry.path))
      )
      const authored = additional.length
        ? new Set(await operation.run(() => host.listProjectFiles()))
        : new Set<string>()
      if (!isCurrent()) return
      const connected = additional
        .filter(path => authored.has(path))
        .map(path => ({ path, name: baseName(path), kind: 'file' as const }))
      setDeleteSelection({ ...acceptedDelete, connected, loading: false })
    } catch (cause) {
      if (!isCurrent()) return
      const error = cause instanceof Error ? cause.message : String(cause)
      setDeleteSelection({ ...acceptedDelete, loading: false, error })
    }
  }

  function setDeleteConnected(checked: boolean, path?: string) {
    if (deleting || !deleteOwner?.isCurrent() || !acceptedDelete.connected.length) return
    let selectedConnectedPaths: Set<string>
    if (path === undefined) {
      selectedConnectedPaths = new Set(
        checked ? acceptedDelete.connected.map(file => file.path) : []
      )
    } else {
      if (!acceptedDelete.connected.some(file => file.path === path)) return
      selectedConnectedPaths = new Set(acceptedDelete.selectedConnectedPaths)
      if (checked) selectedConnectedPaths.add(path)
      else selectedConnectedPaths.delete(path)
    }
    deleteIntent++
    setDeleteSelection({ ...acceptedDelete, selectedConnectedPaths })
  }

  async function confirmDelete() {
    if (deleting) return
    const { selected, connected, selectedConnectedPaths } = acceptedDelete
    const targets = [
      ...selected,
      ...connected.filter(file => selectedConnectedPaths.has(file.path))
    ]
    const operation = deleteOwner,
      intent = deleteIntent
    if (!active || !operation?.isCurrent() || targets.length === 0) return
    const hasDirtyTarget = host.openEditors?.some(
      editor =>
        editor.dirty && targets.some(target => isProjectPathEqualOrUnder(editor.path, target.path))
    )
    if (hasDirtyTarget) {
      await host.withDirtyGuard(
        () => confirmDeleteTargets(targets, operation, intent),
        'Unsaved files before moving to Trash',
        'Save or discard edits in the selected files before retaining their saved contents?'
      )
    } else await confirmDeleteTargets(targets, operation, intent)
  }

  async function confirmDeleteTargets(
    targets: FileTreeEntry[],
    operation: SidebarProjectOperation,
    intent: number
  ) {
    const isCurrent = () =>
      active && intent === deleteIntent && deleteOwner === operation && operation.isCurrent()
    if (deleting || !isCurrent()) return
    const reservation = Symbol('delete-files')
    deleting = reservation
    const finish = beginPending()
    const failed: string[] = []
    const task = taskProgress.start({
      label: 'Move to Trash',
      icon: 'trash-2',
      completed: 0,
      total: targets.length
    })
    let completed = 0
    try {
      for (const target of targets) {
        if (!isCurrent()) return
        operation.assertCurrent()
        task.update({ detail: target.path })
        try {
          await operation.runWrite(() =>
            host.applyMutation({ kind: 'delete', path: target.path, isCurrent })
          )
          operation.assertCurrent()
          if (!isCurrent()) {
            await operation.run(() => tree.refreshDirectories([parentPath(target.path)]))
            return
          }
        } catch (err) {
          if (!operation.isCurrent()) {
            reportOperationError(operation, `Could not delete ${target.name}`, err)
            return
          }
          if (!isCurrent()) {
            await operation.run(() => tree.refreshDirectories([parentPath(target.path)]))
            return
          }
          failed.push(target.path)
          reportError(`Could not move ${target.path} to project Trash`, err)
        }
        task.update({ completed: ++completed })
      }
      if (!isCurrent()) return
      setDeleteOpen(false)
      await operation.run(() =>
        tree.refreshDirectories(targets.map(target => parentPath(target.path)))
      )
      if (failed.length) task.fail(`Could not move to Trash: ${failed.join(', ')}`)
      const retained = targets.length - failed.length
      if (retained > 0) {
        toast.add({
          title: failed.length
            ? `Moved ${retained} of ${targets.length} items to project Trash`
            : targets.length === 1
              ? 'Moved to project Trash'
              : `Moved ${targets.length} items to project Trash`,
          description:
            'Open Trash in Explorer to review original paths and restore retained files. Each unsuccessful path is reported separately.',
          color: failed.length ? 'warning' : 'success',
          icon: 'i-lucide-trash-2'
        })
      }
    } catch (err) {
      if (operation.isCurrent()) task.fail(err)
      reportOperationError(operation, 'Delete failed', err)
    } finally {
      task.finish()
      if (deleting === reservation) deleting = null
      finish()
    }
  }

  // ── Clipboard ─────────────────────────────────────────────────────────

  function setClipboard(entries: readonly FileTreeEntry[], operation: 'copy' | 'cut') {
    const items: ExplorerClipboardItem[] = topLevelEntries(entries).map(entry => ({
      path: entry.path,
      kind: entry.kind
    }))
    clipboard.set(items, operation)
  }

  function canPasteInto(target: FileTreeEntry | null): boolean {
    const value = clipboard.current()
    if (!host.fs || !value) return false
    const directory = target ? targetDirectoryFor(target.path, target.kind) : ''
    return !value.items.some(
      item => item.kind === 'directory' && isProjectPathEqualOrUnder(directory, item.path)
    )
  }

  async function paste(target: FileTreeEntry | null) {
    const operation = host.captureProjectOperation()
    const value = clipboard.current()
    if (!operation || !value) return
    const directory = target ? targetDirectoryFor(target.path, target.kind) : ''
    if (!canPasteInto(target)) {
      toast.add({
        title: 'Cannot paste here',
        description: 'A folder cannot be pasted into itself or one of its children.',
        color: 'error'
      })
      return
    }
    const finish = beginPending()
    const task = taskProgress.start({
      label: value.operation === 'cut' ? 'Move items' : 'Copy items',
      icon: value.operation === 'cut' ? 'folder' : 'copy',
      completed: 0,
      total: value.items.length
    })
    let completed = 0
    let last: string | null = null
    const touched = new Set<string>([directory])
    try {
      for (const item of value.items) {
        task.update({ detail: item.path })
        const destination = await operation.run(() =>
          nextAvailableCopyPath(item.path, directory, item.kind, path => operation.fs.exists(path))
        )
        if (value.operation === 'cut') {
          if (parentPath(item.path) === directory) continue
          await operation.runWrite(() =>
            host.applyMutation({ kind: 'rename', path: item.path, to: destination })
          )
          operation.assertCurrent()
          if (item.kind === 'directory') tree.remapExpanded(item.path, destination)
          touched.add(parentPath(item.path))
        } else {
          await operation.fs.copy(item.path, destination)
          await operation.run(() =>
            host.notifyMutation({ kind: 'copy', path: item.path, to: destination })
          )
        }
        last = destination
        task.update({ completed: ++completed })
      }
      if (value.operation === 'cut') clipboard.clear()
      if (directory) await operation.run(() => tree.expand(directory))
      await operation.run(() => tree.refreshDirectories(touched))
      if (last) options.reveal(last, true)
    } catch (err) {
      if (operation.isCurrent()) task.fail(err)
      reportOperationError(operation, 'Paste failed', err)
    } finally {
      task.finish()
      finish()
    }
  }

  async function duplicate(entry: FileTreeEntry) {
    const operation = host.captureProjectOperation()
    if (!operation) return
    const task = taskProgress.start({ label: 'Duplicate item', icon: 'copy', detail: entry.path })
    try {
      const target = await operation.run(() =>
        nextAvailableCopyPath(entry.path, parentPath(entry.path), entry.kind, path =>
          operation.fs.exists(path)
        )
      )
      await operation.fs.copy(entry.path, target)
      task.update({ detail: `Refreshing ${target}` })
      await operation.run(() => host.notifyMutation({ kind: 'copy', path: entry.path, to: target }))
      await operation.run(() => tree.refreshDirectories([parentPath(entry.path)]))
      options.reveal(target, true)
      startRename({ ...entry, path: target, name: baseName(target) })
    } catch (err) {
      if (operation.isCurrent()) task.fail(err)
      reportOperationError(operation, 'Duplicate failed', err)
    } finally {
      task.finish()
    }
  }

  // ── Move (drag & drop) ────────────────────────────────────────────────

  async function move(paths: readonly string[], toDirectory: string) {
    const operation = host.captureProjectOperation()
    if (!operation) return
    const entries = topLevelEntries(paths.map(path => ({ path })))
    const touched = new Set<string>([toDirectory])
    let last: string | null = null
    const task = taskProgress.start({
      label: 'Move items',
      icon: 'folder',
      completed: 0,
      total: entries.length
    })
    const failures: string[] = []
    let completed = 0
    try {
      for (const { path } of entries) {
        task.update({ detail: path })
        const to = moveTargetPath(path, toDirectory)
        if (!to) continue
        try {
          if (await operation.fs.exists(to)) {
            failures.push(`${path}: destination already exists`)
            toast.add({
              title: 'Cannot move here',
              description: `“${to}” already exists.`,
              color: 'error',
              icon: 'i-lucide-triangle-alert'
            })
            continue
          }
          const kind = tree.findEntry(path)?.kind
          await operation.runWrite(() => host.applyMutation({ kind: 'rename', path, to }))
          operation.assertCurrent()
          if (kind === 'directory') tree.remapExpanded(path, to)
          touched.add(parentPath(path))
          last = to
          task.update({ completed: ++completed })
        } catch (err) {
          failures.push(`${path}: ${err instanceof Error ? err.message : String(err)}`)
          reportOperationError(operation, 'Move failed', err)
          if (!operation.isCurrent()) return
        }
      }
      try {
        if (toDirectory) await operation.run(() => tree.expand(toDirectory))
        await operation.run(() => tree.refreshDirectories(touched))
        if (last) options.reveal(last)
      } catch (err) {
        if (operation.isCurrent()) {
          task.fail(err)
          reportError('Move failed', err)
        }
      }
      if (failures.length && operation.isCurrent()) task.fail(failures.join('\n'))
    } finally {
      task.finish()
    }
  }

  /** Copy files dropped from the operating system into a project folder. */
  async function importFiles(files: readonly File[], toDirectory: string) {
    const operation = host.captureProjectOperation()
    if (!operation || files.length === 0) return
    const finish = beginPending()
    const task = taskProgress.start({
      label: 'Import files',
      icon: 'download',
      completed: 0,
      total: files.length
    })
    let completed = 0
    let last: string | null = null
    try {
      // Reserve names from one directory listing, rather than one IPC existence
      // check per input. Imported folders get a new root, never a merge/overwrite.
      const occupied = new Set(
        (await operation.fs.list(toDirectory)).map(entry =>
          joinProjectPath(toDirectory, entry.name).normalize('NFC').toLowerCase()
        )
      )
      const reserve = (name: string, directory: string, kind: 'file' | 'directory') => {
        let path = joinProjectPath(directory, name)
        for (let index = 1; occupied.has(path.normalize('NFC').toLowerCase()); index++)
          path = joinProjectPath(directory, copyName(name, kind, index))
        occupied.add(path.normalize('NFC').toLowerCase())
        return path
      }
      const folders = new Map<string, string>()
      const planned = files.map(file => {
        const relative = file.webkitRelativePath || file.name
        const parts = joinProjectPath(relative).split('/')
        if (parts.at(-1) !== file.name) throw new Error(`Invalid import path: ${relative}`)
        let directory = toDirectory
        if (parts.length > 1) {
          const root = parts.shift()!
          let target = folders.get(root)
          if (!target) {
            target = reserve(root, toDirectory, 'directory')
            folders.set(root, target)
          }
          directory = joinProjectPath(target, ...parts.slice(0, -1))
        }
        return { file, path: reserve(file.name, directory, 'file') }
      })
      // Bounded binary frames amortize host calls without buffering the entire
      // selection. Large individual files stay in their own batch.
      for (let offset = 0; offset < planned.length;) {
        const chunk: typeof planned = []
        let bytes = 0
        while (offset < planned.length && chunk.length < 32) {
          const next = planned[offset]!
          if (chunk.length && bytes + next.file.size > 16 * 1024 * 1024) break
          chunk.push(next)
          bytes += next.file.size
          offset++
        }
        task.update({ detail: `Reading ${chunk.length} files` })
        const contents = await mapConcurrent(chunk, 8, async entry => ({
          path: entry.path,
          bytes: new Uint8Array(await operation.run(() => entry.file.arrayBuffer()))
        }))
        task.update({ detail: `Writing ${chunk.length} files` })
        if (operation.fs.writeFiles) await operation.fs.writeFiles(contents)
        else
          await mapConcurrent(contents, 8, entry =>
            operation.fs.writeBytes(entry.path, entry.bytes)
          )
        task.update({ detail: 'Publishing imported files' })
        await operation.run(() =>
          host.notifyMutation({
            kind: 'createMany',
            path: toDirectory,
            requirePublication: true,
            files: contents.map(entry => {
              let content = ''
              try {
                content = new TextDecoder('utf-8', { fatal: true }).decode(entry.bytes)
              } catch {
                /* Binary path-only entry. */
              }
              return { path: entry.path, content }
            })
          })
        )
        completed += contents.length
        task.update({ completed })
        last = contents.at(-1)?.path ?? last
      }
      task.update({ detail: 'Refreshing Explorer', total: undefined })
      if (toDirectory) await operation.run(() => tree.expand(toDirectory))
      await operation.run(() => tree.refreshDirectories([toDirectory]))
      if (last) options.reveal(last)
      toast.add({
        title: files.length === 1 ? `Added ${files[0]!.name}` : `Added ${files.length} files`,
        color: 'success',
        icon: 'i-lucide-file-plus'
      })
    } catch (err) {
      if (operation.isCurrent()) {
        task.fail(err)
        await operation
          .run(() =>
            host.notifyMutation({
              kind: 'copy',
              path: toDirectory,
              to: toDirectory,
              requirePublication: true
            })
          )
          .catch(() => {})
        await operation.run(() => tree.refreshDirectories([toDirectory])).catch(() => {})
      }
      reportOperationError(operation, 'Could not add files', err)
    } finally {
      task.finish()
      finish()
    }
  }

  // ── Paths ─────────────────────────────────────────────────────────────

  function absolutePath(path: string): string {
    const root = host.projectPath
    if (!root) return path
    const separator = root.includes('\\') && !root.includes('/') ? '\\' : '/'
    return path
      ? `${root.replace(/[\\/]$/, '')}${separator}${path.replaceAll('/', separator)}`
      : root
  }

  async function copyToClipboard(text: string, label: string) {
    try {
      await writeClipboardText(text)
      toast.add({
        title: label,
        description: text,
        color: 'success',
        icon: 'i-lucide-clipboard-check'
      })
    } catch (err) {
      reportError('Could not copy to clipboard', err)
    }
  }

  // ── Context menu ──────────────────────────────────────────────────────

  function openWithItems(entry: FileTreeEntry): IdeMenuItem[] {
    if (entry.kind !== 'file') return []
    const actions = createFileOpenActions(
      {
        path: entry.path,
        fileType: bedrockFileType(entry.path),
        behaviorPackRoot: host.packRoots.behaviorPack
      },
      listIdeFileOpeners(),
      (opener, path) => host.openWith(opener.id, path)
    )
    return [
      ...actions.map(action => ({
        label: typeof action.title === 'function' ? action.title() : action.title,
        icon: typeof action.icon === 'function' ? action.icon() : action.icon,
        onSelect: () => action.run?.()
      })),
      ...extensionFileOpeners(entry.path).map(opener => ({
        label: opener.title,
        icon: opener.icon,
        onSelect: () =>
          void Promise.resolve(host.openWith(opener.id, entry.path)).catch(err =>
            reportError(`Could not open with ${opener.title}`, err)
          )
      }))
    ]
  }

  /** Extension actions for one file, such as unwrapping a Blockbench project. */
  function extensionActionItems(entry: FileTreeEntry, placement?: 'open'): IdeMenuItem[] {
    if (entry.kind !== 'file') return []
    return extensionFileActions(entry.path)
      .filter(action => action.placement === placement)
      .map(action => ({
        label: action.title,
        icon: action.icon,
        onSelect: () =>
          void runExtensionFileAction(action.id, entry.path).catch(err =>
            reportError(`Could not run ${action.title}`, err)
          )
      }))
  }

  /** Asset creators that apply in this directory; others stay out of the menu. */
  function createItems(directory: string): IdeMenuItem[] {
    const structureDirectory = structureDirectoryFor(directory)
    const behaviorPack = host.packRoots.behaviorPack ?? 'BP'
    const jigsawRoot = joinProjectPath(behaviorPack, 'worldgen/structures')
    const jigsawDirectory = isProjectPathEqualOrUnder(directory, jigsawRoot)
      ? directory
      : directory === behaviorPack || directory === joinProjectPath(behaviorPack, 'worldgen')
        ? jigsawRoot
        : null
    const worldDirectory = host.worldRoots.find(root => root === directory) ?? null
    return [
      {
        label: 'New Texture…',
        icon: 'i-lucide-image-plus',
        onSelect: () =>
          host.createTexture(
            textureCreateTargetForPath(directory || '', 'directory', host.packRoots)
          )
      },
      ...(structureDirectory
        ? [
            {
              label: 'New Structure…',
              icon: 'i-lucide-box',
              onSelect: () => host.createStructure(structureDirectory)
            }
          ]
        : []),
      ...(jigsawDirectory
        ? [
            {
              label: 'New Jigsaw Structure…',
              icon: 'i-lucide-puzzle',
              onSelect: () => host.createJigsaw(jigsawDirectory)
            }
          ]
        : []),
      ...(worldDirectory
        ? [
            {
              label: 'New World…',
              icon: 'i-lucide-globe-2',
              onSelect: () => host.createWorld(worldDirectory)
            }
          ]
        : [])
    ]
  }

  function newItems(directory: string): IdeMenuItem[] {
    return [
      {
        label: 'New File…',
        icon: 'i-lucide-file-plus',
        onSelect: () => void startCreate('file', directory)
      },
      {
        label: 'New Folder…',
        icon: 'i-lucide-folder-plus',
        onSelect: () => void startCreate('directory', directory)
      },
      ...createItems(directory)
    ]
  }

  function revealItem(target: FileTreeEntry): IdeMenuItem[] {
    if (!host.revealInFileManager) return []
    return [
      {
        label: 'Reveal in File Manager',
        icon: 'i-lucide-external-link',
        onSelect: () =>
          void host
            .revealInFileManager?.(target.path)
            .catch(err => reportError('Could not reveal path', err))
      }
    ]
  }

  function pasteItem(target: FileTreeEntry | null): IdeMenuItem {
    return {
      label: 'Paste',
      icon: 'i-lucide-clipboard-paste',
      kbds: kb({ key: 'v', primary: true }),
      quick: true,
      disabled: !canPasteInto(target),
      onSelect: () => void paste(target)
    }
  }

  function clipboardItems(subjects: readonly FileTreeEntry[], target: FileTreeEntry) {
    return [
      {
        label: 'Cut',
        icon: 'i-lucide-scissors',
        kbds: kb({ key: 'x', primary: true }),
        quick: true,
        onSelect: () => setClipboard(subjects, 'cut')
      },
      {
        label: 'Copy',
        icon: 'i-lucide-copy',
        kbds: kb({ key: 'c', primary: true }),
        quick: true,
        onSelect: () => setClipboard(subjects, 'copy')
      },
      pasteItem(target)
    ] satisfies IdeMenuItem[]
  }

  function duplicateItems(target: FileTreeEntry): IdeMenuItem[] {
    const featureDuplicate = host.duplicateFeature
    const featureLabel = target.kind === 'file' ? featureDuplicate?.labelOf(target.path) : null
    return [
      {
        label: 'Duplicate',
        icon: 'i-lucide-copy-plus',
        quick: true,
        onSelect: () => void duplicate(target)
      },
      ...(featureDuplicate && featureLabel
        ? [
            {
              label: `Duplicate ${featureLabel}…`,
              icon: 'i-lucide-boxes',
              onSelect: () => void featureDuplicate.open(target.path)
            }
          ]
        : [])
    ]
  }

  function pathItems(subjects: readonly FileTreeEntry[]): IdeMenuItem[] {
    const paths = subjects.map(entry => entry.path)
    const plural = paths.length > 1 ? 's' : ''
    return [
      {
        label: `Copy Path${plural}`,
        icon: 'i-lucide-link',
        kbds: kb({ key: 'c', primary: true, alt: true }),
        onSelect: () => void copyToClipboard(paths.map(absolutePath).join('\n'), 'Path copied')
      },
      {
        label: `Copy Relative Path${plural}`,
        icon: 'i-lucide-link-2',
        kbds: kb({ key: 'c', primary: true, alt: true, shift: true }),
        onSelect: () => void copyToClipboard(paths.join('\n'), 'Relative path copied')
      }
    ]
  }

  function editItems(target: FileTreeEntry): IdeMenuItem[] {
    return [
      {
        label: 'Rename…',
        icon: 'i-lucide-pencil',
        kbds: kb({ key: treeRenameKey() }),
        quick: true,
        onSelect: () => startRename(target)
      },
      deleteItem([target])
    ]
  }

  function deleteItem(subjects: readonly FileTreeEntry[]): IdeMenuItem {
    return {
      label: subjects.length > 1 ? `Delete ${subjects.length} Items` : 'Delete',
      icon: 'i-lucide-trash-2',
      color: 'error',
      kbds: kb({ key: 'delete' }),
      quick: true,
      onSelect: () => void requestDelete(subjects)
    }
  }

  function fileMenu(target: FileTreeEntry): IdeMenuSections {
    const openWith = openWithItems(target)
    return [
      [
        {
          label: 'Open',
          icon: 'i-lucide-file',
          onSelect: () => host.openFile(target.path, { preview: false })
        },
        {
          label: 'Open to the Side',
          icon: 'i-lucide-columns-2',
          kbds: kb({ key: 'enter', alt: true }),
          onSelect: () => host.openFile(target.path, { preview: false, side: true })
        },
        ...(openWith.length > 0
          ? [{ label: 'Open With', icon: 'i-lucide-panels-top-left', children: [openWith] }]
          : []),
        ...(host.featureGroups
          ? [
              {
                label: 'Open as Feature Group…',
                icon: 'i-lucide-layers',
                onSelect: () => host.featureGroups!.open(target.path)
              }
            ]
          : []),
        ...extensionActionItems(target, 'open')
      ],
      extensionActionItems(target),
      [...clipboardItems([target], target), ...duplicateItems(target)],
      [...pathItems([target]), ...revealItem(target)],
      editItems(target)
    ]
  }

  function directoryMenu(target: FileTreeEntry): IdeMenuSections {
    return [
      newItems(target.path),
      [
        {
          label: 'Find in Folder…',
          icon: 'i-lucide-text-search',
          kbds: kb({ key: 'f', alt: true, shift: true }),
          onSelect: () => host.findInFolder(target.path)
        },
        ...revealItem(target)
      ],
      [...clipboardItems([target], target), ...duplicateItems(target)],
      pathItems([target]),
      editItems(target)
    ]
  }

  function selectionMenu(target: FileTreeEntry, selection: readonly FileTreeEntry[]) {
    return [
      clipboardItems(selection, target),
      pathItems(selection),
      [deleteItem(selection)]
    ] satisfies IdeMenuSections
  }

  function emptyMenu(): IdeMenuSections {
    return [
      newItems(''),
      [pasteItem(null)],
      [
        { label: 'Refresh', icon: 'i-lucide-refresh-cw', onSelect: () => void tree.refresh() },
        {
          label: 'Collapse All',
          icon: 'i-lucide-list-chevrons-down-up',
          onSelect: () => tree.collapseAll()
        }
      ]
    ]
  }

  /** One fixed menu per target kind: a file, a folder, a multi-selection, or empty space. */
  function contextMenu(
    target: FileTreeEntry | null,
    selection: readonly FileTreeEntry[]
  ): IdeMenuSections {
    if (!host.fs) return []
    const multi =
      target !== null && selection.length > 1 && selection.some(entry => entry.path === target.path)
    const sections = !target
      ? emptyMenu()
      : multi
        ? selectionMenu(target, selection)
        : target.kind === 'directory'
          ? directoryMenu(target)
          : fileMenu(target)
    return sections.filter(section => section.length > 0)
  }

  /** Explorer keyboard shortcuts on the focused/selected rows; the tree owns open and rename keys. */
  function onKeydown(
    event: KeyboardEvent,
    focused: FileTreeEntry | null,
    selection: readonly FileTreeEntry[]
  ) {
    const primary = event.metaKey || event.ctrlKey
    const alt = hasAltModifier(event)
    const composed = alt && isMacPlatform() && !/^[a-z]$/i.test(event.key)
    const key = (composed ? normalizeKeyboardShortcut(event, true).key : event.key).toLowerCase()
    const subjects = selection.length > 0 ? selection : focused ? [focused] : []
    if ((event.key === 'Delete' || (primary && event.key === 'Backspace')) && subjects.length > 0) {
      event.preventDefault()
      void requestDelete(subjects)
    } else if (primary && alt && key === 'c' && subjects.length > 0) {
      event.preventDefault()
      void copyToClipboard(
        subjects.map(entry => (event.shiftKey ? entry.path : absolutePath(entry.path))).join('\n'),
        'Path copied'
      )
    } else if (primary && !alt && key === 'c' && subjects.length > 0) {
      event.preventDefault()
      setClipboard(subjects, 'copy')
    } else if (primary && !alt && key === 'x' && subjects.length > 0) {
      event.preventDefault()
      setClipboard(subjects, 'cut')
    } else if (primary && !alt && key === 'v') {
      event.preventDefault()
      void paste(focused)
    } else if (alt && event.shiftKey && key === 'f' && focused) {
      event.preventDefault()
      host.findInFolder(targetDirectoryFor(focused.path, focused.kind))
    } else if (event.key === 'Escape' && clipboard.current()?.operation === 'cut') {
      clipboard.clear()
    }
  }

  return {
    inputValue,
    inputMessage,
    pending,
    deleteDialog,
    setDeleteOpen,
    setDeleteConnected,
    trashOpen,
    trashEntries,
    trashError,
    setTrashOpen,
    refreshTrash,
    restoreTrash,
    purgeTrash,
    emptyTrash,
    sweepTrash,
    cutPaths,
    startCreate,
    commitCreate,
    startRename,
    commitRename,
    cancelInput,
    requestDelete,
    confirmDelete,
    setClipboard,
    canPasteInto,
    paste,
    duplicate,
    move,
    importFiles,
    contextMenu,
    onKeydown
  }
}
