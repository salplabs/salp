import { createMemo } from '@solidjs/signals'
import { isProjectPathEqualOrUnder, moveTargetPath } from '@salplabs/ide-runtime/browser/shell'
import { taskProgress } from '~/shell/taskProgress'
import {
  nextAvailableCopyPath,
  targetDirectoryFor,
  type ExplorerClipboardItem,
  type ExplorerClipboardStore
} from './explorerClipboard'
import { baseName, parentPath, topLevelEntries, type FileTreeEntry } from './fileTree'
import type { ExplorerWrite } from './explorerProgress'

/** Copies and moves entries within the project: the clipboard, Duplicate, and dragging. */
export function useExplorerTransfers(
  context: ExplorerWrite<
    'fs' | 'projectKey' | 'projectName',
    'expand' | 'findEntry' | 'remapExpanded'
  >,
  options: {
    clipboardStore: ExplorerClipboardStore
    /** A duplicate gets its name right away. */
    startRename(entry: FileTreeEntry): void
  }
) {
  const { host, tree, toast, reveal, beginPending, reportError, reportOperationError } = context
  const clipboard = options.clipboardStore.forProject(
    () => host.projectKey ?? host.projectName ?? 'salp-project'
  )
  const cutPaths = createMemo(() => {
    const value = clipboard.current()
    return value?.operation === 'cut' ? new Set(value.items.map(item => item.path)) : null
  })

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
          await operation.runWrite(() =>
            host.applyMutation({ kind: 'copy', path: item.path, to: destination })
          )
        }
        last = destination
        task.update({ completed: ++completed })
      }
      if (value.operation === 'cut') clipboard.clear()
      if (directory) await operation.run(() => tree.expand(directory))
      await operation.run(() => tree.refreshDirectories(touched))
      if (last) reveal(last, true)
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
      await operation.runWrite(() =>
        host.applyMutation({ kind: 'copy', path: entry.path, to: target })
      )
      task.update({ detail: `Refreshing ${target}` })
      await operation.run(() => tree.refreshDirectories([parentPath(entry.path)]))
      reveal(target, true)
      options.startRename({ ...entry, path: target, name: baseName(target) })
    } catch (err) {
      if (operation.isCurrent()) task.fail(err)
      reportOperationError(operation, 'Duplicate failed', err)
    } finally {
      task.finish()
    }
  }

  /** Moves what was dragged onto a folder. */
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
        if (last) reveal(last)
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

  return {
    cutPaths,
    setClipboard,
    canPasteInto,
    paste,
    duplicate,
    move,
    /** Takes back a Cut that hasn't been pasted. Copied entries stay. */
    cancelCut() {
      if (clipboard.current()?.operation === 'cut') clipboard.clear()
    }
  }
}
