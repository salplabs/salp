import { mapConcurrent } from '@salplabs/task-queue'
import {
  captureProjectOperation,
  type CaptureFileChangeNotifications,
  type FileChangeNotifications,
  type ProjectOperation
} from '~/utils/projectOperation'
import type { Accessor } from '@solidjs/signals'
import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import { documentPathSuffix } from '~/workbench/editor/documentIdentity'
import {
  dispatchWorkspaceMutations,
  isBinaryProjectAsset,
  configuredWorldFilter,
  type WorkspaceMutation
} from '~/utils/workspaceEvents'
import type { NotificationSink } from '~/utils/notifications'
import type { useIdeDocuments } from './useIdeDocuments'

export type ExplorerMutation = {
  kind: 'create' | 'rename' | 'delete' | 'mkdir' | 'copy' | 'createMany'
  path: string
  to?: string
  files?: readonly { path: string; content: string }[]
  /** Recovery callers retain their copy until all workspace consumers acknowledge. */
  requirePublication?: boolean
}

export function useIdeFileMutations(options: {
  workspace: { project: Accessor<OpenedProject | null>; currentProject(): OpenedProject | null }
  documents: ReturnType<typeof useIdeDocuments>
  build: { scheduleWatchBuild: () => void }
  captureFileChangeNotifications: CaptureFileChangeNotifications
  /**
   * Finds what names `from` by path. Call what it returns after the move to make that name `to`;
   * it is false if some of it could not.
   */
  updateFileReferences: (from: string, to: string) => Promise<() => Promise<boolean>>
  markProjectIndexDirty: () => void
  refreshGitStatusQuietly: () => void
  toast: NotificationSink
}) {
  const {
    workspace,
    documents,
    build,
    captureFileChangeNotifications,
    updateFileReferences,
    markProjectIndexDirty,
    refreshGitStatusQuietly,
    toast
  } = options

  /** The files in the folder `path`, or `null` when it is a file. */
  async function listFolder(operation: ProjectOperation, path: string): Promise<string[] | null> {
    let entries
    try {
      entries = await operation.fs.list(path)
    } catch {
      operation.assertCurrent()
      return null
    }
    const files: string[] = []
    for (const entry of entries) {
      if (entry.kind !== 'directory') files.push(entry.path)
      else files.push(...((await listFolder(operation, entry.path)) ?? []))
    }
    return files
  }

  /** Tell the language index about files that appeared on disk. */
  async function publishFiles(
    operation: ProjectOperation,
    notify: FileChangeNotifications,
    paths: readonly string[]
  ) {
    // World databases hold many large files the index has no use for.
    const isWorld = await configuredWorldFilter(operation.fs, paths)
    operation.assertCurrent()
    const files = paths.filter(path => !isWorld(path))
    for (let offset = 0; offset < files.length; offset += 64) {
      const changes = await mapConcurrent(files.slice(offset, offset + 64), 8, async path => {
        let source = ''
        try {
          if (!isBinaryProjectAsset(path)) source = await operation.fs.readText(path)
        } catch {
          operation.assertCurrent() /* Binary assets remain path-only. */
        }
        return { path, source }
      })
      if (notify.batch) await operation.run(() => notify.batch!(changes))
      else
        for (const change of changes) await operation.run(() => notify(change.path, change.source))
    }
  }

  async function applyExplorerMutation(
    payload: {
      kind: 'rename' | 'delete'
      path: string
      to?: string
      content?: string
      isCurrent?: () => boolean
    },
    /** Runs once a rename has happened on disk, whatever fails after it. */
    onMoved?: () => void
  ) {
    const operation = captureProjectOperation(workspace.currentProject, documents)
    if (!operation) {
      throw new Error('No project is open')
    }
    const opened = operation.project
    const notify = captureFileChangeNotifications()
    const sinks = {
      session: opened.session,
      fs: opened.fs,
      isCurrent: operation.isCurrent,
      notifyLsp: (path: string, source: string | null, revision?: number) =>
        notify(path, source, { revision }),
      ...(notify.batch
        ? {
            notifyLspBatch: (
              changes: readonly { path: string; source: string | null; revision?: number }[]
            ) => notify.batch!(changes)
          }
        : {}),
      scheduleWatch: () => build.scheduleWatchBuild()
    }
    if (payload.kind === 'delete') {
      await operation.controller.deletePath(payload.path, {
        async removeOnDisk() {
          const { trashProjectPath } = await import('@salplabs/ide-runtime/browser/trash')
          await trashProjectPath(operation.fs, payload.path, {
            scope: opened.fs,
            isCurrent: () => operation.isCurrent() && (payload.isCurrent?.() ?? true)
          })
        },
        async publishMutation() {
          await dispatchWorkspaceMutations(sinks, [{ kind: 'unlink', path: payload.path }])
        },
        closeOpen(removed) {
          operation.assertCurrent()
          const existing = documents.getByPath(removed)
          if (existing) documents.close(existing.id)
        }
      })
      operation.assertCurrent()
      markProjectIndexDirty()
      refreshGitStatusQuietly()
      return
    }
    if (!payload.to) {
      throw new Error('Rename requires a destination path')
    }
    const from = payload.path
    const to = payload.to
    await operation.controller.renamePath(from, to, {
      async renameOnDisk() {
        await operation.fs.rename(from, to)
        onMoved?.()
      },
      async publishMutation() {
        operation.assertCurrent()
        const openUnder = documents
          .files()
          .filter(file => documentPathSuffix(file.path, from) !== null)
        const openRenames = async () => {
          const mutations: WorkspaceMutation[] = []
          for (const file of openUnder) {
            const suffix = documentPathSuffix(file.path, from)
            if (!suffix) continue
            mutations.push({
              kind: 'rename',
              path: file.path,
              to: `${to}${suffix}`,
              content: (await operation.readCanonicalText(file.path)) ?? ''
            })
          }
          return mutations
        }

        const moved = await listFolder(operation, to)
        if (moved) {
          const open = await openRenames()
          await dispatchWorkspaceMutations(sinks, [
            { kind: 'rescan', path: from },
            { kind: 'rescan', path: to },
            ...open
          ])
          await operation.run(() => notify(from, null))
          const published = new Set(open.map(mutation => mutation.to))
          await publishFiles(
            operation,
            notify,
            moved.filter(path => !published.has(path))
          )
          return
        }

        let content: string
        try {
          content =
            payload.content ??
            (await operation.readCanonicalText(from)) ??
            (await operation.fs.readText(to))
        } catch {
          operation.assertCurrent()
          // Preserve renamed binary assets as path-only index entries.
          content = ''
        }

        await dispatchWorkspaceMutations(sinks, [
          { kind: 'rename', path: from, to, content },
          ...(await openRenames())
        ])
      },
      remap: (renameFrom, renameTo) => {
        operation.assertCurrent()
        documents.remapPath(renameFrom, renameTo)
      }
    })
    operation.assertCurrent()
    markProjectIndexDirty()
    refreshGitStatusQuietly()
  }

  /**
   * A rename, move or delete the user asked for on the file itself. The files
   * naming it follow it; a rename that starts from a name in the source brings
   * its own reference edits and uses {@link applyExplorerMutation}.
   */
  async function applyUserMutation(payload: Parameters<typeof applyExplorerMutation>[0]) {
    if (payload.kind !== 'rename' || !payload.to) return applyExplorerMutation(payload)
    const project = workspace.currentProject()
    const warn = (description: string) =>
      toast.add({ title: 'References were not updated', description, color: 'warning' })
    let updateReferences: (() => Promise<boolean>) | undefined
    let failure: unknown
    try {
      updateReferences = await updateFileReferences(payload.path, payload.to)
    } catch (err) {
      failure = err
    }
    if (workspace.currentProject() !== project) throw new Error('Workspace operation is stale')
    let hasMoved = false
    try {
      await applyExplorerMutation(payload, () => {
        hasMoved = true
      })
    } finally {
      if (hasMoved && workspace.currentProject() === project) {
        try {
          if (updateReferences && !(await updateReferences()))
            failure = `Files that changed in the meantime still name “${payload.path}”.`
        } catch (error) {
          failure = error
        }
        if (failure && workspace.currentProject() === project)
          warn(failure instanceof Error ? failure.message : String(failure))
      }
    }
  }

  async function onExplorerMutated(payload: ExplorerMutation) {
    const operation = captureProjectOperation(workspace.currentProject, documents)
    if (!operation) {
      if (payload.requirePublication)
        throw new Error('No current project can publish the restored files.')
      return
    }
    const opened = operation.project
    const notify = captureFileChangeNotifications()
    // Rename/delete (including cut/move) must use applyExplorerMutation so disk
    // ops run inside WorkspaceController — never FS-then-emit with no-op disk.
    if (payload.kind === 'rename' || payload.kind === 'delete') {
      try {
        await applyExplorerMutation({ ...payload, kind: payload.kind })
      } catch (err) {
        if (payload.requirePublication) throw err
        if (!operation.isCurrent()) return
        toast.add({
          title: 'Could not sync file change',
          description: err instanceof Error ? err.message : String(err),
          color: 'error'
        })
      }
      return
    }
    const sinks = {
      session: opened.session,
      fs: opened.fs,
      isCurrent: operation.isCurrent,
      notifyLsp: (path: string, source: string | null, revision?: number) =>
        notify(path, source, { revision }),
      ...(notify.batch
        ? {
            notifyLspBatch: (
              changes: readonly { path: string; source: string | null; revision?: number }[]
            ) => notify.batch!(changes)
          }
        : {}),
      scheduleWatch: () => build.scheduleWatchBuild()
    }
    try {
      if (payload.kind === 'createMany') {
        await dispatchWorkspaceMutations(
          sinks,
          (payload.files ?? []).map(file => ({
            kind: 'add',
            path: file.path,
            content: file.content
          }))
        )
      } else if (payload.kind === 'create') {
        const content = await operation.fs.readText(payload.path)
        await dispatchWorkspaceMutations(sinks, [{ kind: 'add', path: payload.path, content }])
      } else if (payload.kind === 'mkdir') {
        await dispatchWorkspaceMutations(sinks, [{ kind: 'mkdir', path: payload.path }])
      } else if (payload.kind === 'copy' && payload.to) {
        await operation.controller.rescan(payload.to, {
          async publishMutation(path) {
            await dispatchWorkspaceMutations(sinks, [{ kind: 'rescan', path }])
          }
        })
        await publishFiles(
          operation,
          notify,
          (await listFolder(operation, payload.to)) ?? [payload.to]
        )
      }
      operation.assertCurrent()
      markProjectIndexDirty()
      refreshGitStatusQuietly()
    } catch (err) {
      if (payload.requirePublication) throw err
      if (!operation.isCurrent()) return
      toast.add({
        title: 'Could not sync file change',
        description: err instanceof Error ? err.message : String(err),
        color: 'error'
      })
    }
  }

  return { applyExplorerMutation, applyUserMutation, onExplorerMutated }
}
