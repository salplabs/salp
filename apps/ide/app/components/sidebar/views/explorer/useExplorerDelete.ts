import { createMemo, createSignal, getOwner, onCleanup } from '@solidjs/signals'
import { isProjectPathEqualOrUnder } from '@salplabs/ide-runtime/browser/shell'
import type { SidebarProjectOperation } from '~/shared/sidebarHost'
import { taskProgress } from '~/shared/taskProgress'
import { baseName, parentPath, type FileTreeEntry } from '~/utils/fileTree'
import type { DiscardedEdits } from '~/workbench/resources/discardedEdits'
import { topLevelEntries, type ExplorerContext } from './explorerContext'

/** Asks before it deletes, offers the files that belong to the same feature, and moves to Trash. */
export function useExplorerDelete(context: ExplorerContext) {
  const { host, tree, toast, pending, beginPending, reportError, reportOperationError } = context
  let active = true
  let deleteOwner: SidebarProjectOperation | null = null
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
      pending: pending()
    }
  })

  function closeDelete() {
    deleteIntent++
    deleteOwner = null
    setDeleteSelection(emptyDelete)
  }
  if (getOwner())
    onCleanup(() => {
      closeDelete()
      active = false
    })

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
    await host.withFileGuard(
      targets.map(target => target.path),
      discarded => confirmDeleteTargets(targets, operation, intent, discarded),
      'Unsaved files before moving to Trash',
      'Save or discard edits in the selected files before retaining their saved contents?'
    )
  }

  async function confirmDeleteTargets(
    targets: FileTreeEntry[],
    operation: SidebarProjectOperation,
    intent: number,
    discarded?: DiscardedEdits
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
            host.applyMutation({
              kind: 'delete',
              path: target.path,
              discarded,
              isCurrent
            })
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
      closeDelete()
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

  return { deleteDialog, closeDelete, setDeleteConnected, requestDelete, confirmDelete }
}
