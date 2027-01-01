import {
  fileEvents,
  writeEntries,
  type EntryChange,
  type ProjectFilePublisher
} from '~/utils/projectFiles'
import { mapConcurrent } from '@salplabs/task-queue'
import {
  captureProjectOperation,
  type FileChangeNotifications,
  type ProjectOperation
} from '~/utils/projectOperation'
import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import { documentPathSuffix } from '~/workbench/editor/documentIdentity'
import {
  isBinaryProjectAsset,
  configuredWorldFilter,
  type WorkspaceMutation
} from '~/utils/workspaceEvents'
import type { NotificationSink } from '~/utils/notifications'
import type { IdeDocuments } from './useIdeDocuments'

export function useIdeFileMutations(options: {
  workspace: { currentProject(): OpenedProject | null }
  documents: IdeDocuments
  publisher: Omit<ProjectFilePublisher, 'emitAssetChange'>
  /**
   * Finds what names `from` by path. Call what it returns after the move to make that name `to`;
   * it is false if some of it could not.
   */
  updateFileReferences: (from: string, to: string) => Promise<() => Promise<boolean>>
  toast: NotificationSink
}) {
  const { workspace, documents, publisher, updateFileReferences, toast } = options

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

  /** The text of an open file. Saves wait for the move, so this must not wait for them. */
  async function openText(operation: ProjectOperation, path: string): Promise<string | undefined> {
    const resource = documents.getResource(path)
    await operation.run(() => resource?.flushEdits())
    return resource?.snapshot().source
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
          if (!isBinaryProjectAsset(path)) {
            const saved = await operation.fs.readText(path)
            source = (await openText(operation, path)) ?? saved
          }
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

  function begin() {
    const operation = captureProjectOperation(workspace.currentProject, documents)
    if (!operation) throw new Error('No project is open')
    const events = fileEvents(
      operation,
      publisher.captureFileChangeNotifications,
      publisher.scheduleWatchBuild
    )
    return { operation, events }
  }

  async function applyExplorerMutation(
    payload: EntryChange,
    { operation, events }: ReturnType<typeof begin> = begin(),
    onMoved?: () => void
  ) {
    const { notify, publish } = events
    operation.assertCurrent()
    await writeEntries(operation, documents, payload, async changes => {
      if (payload.kind !== 'rename') {
        await publish(changes)
        const first = changes[0]
        if (first?.kind === 'rescan')
          await publishFiles(
            operation,
            notify,
            (await listFolder(operation, first.path)) ?? [first.path]
          )
        return
      }
      onMoved?.()
      operation.assertCurrent()
      const [, ...studioChanges] = changes
      const { path: from, to } = payload
      const moved = await listFolder(operation, to)
      const open: WorkspaceMutation[] = []
      for (const file of documents.groupStore.listDocuments()) {
        const suffix = documentPathSuffix(file.path, from)
        if (!suffix) continue
        open.push({
          kind: 'rename',
          path: file.path,
          to: `${to}${suffix}`,
          content: (await openText(operation, file.path)) ?? ''
        })
      }
      if (moved) {
        await publish([
          { kind: 'rescan', path: from },
          { kind: 'rescan', path: to },
          ...open,
          ...studioChanges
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
          payload.content ?? (await openText(operation, from)) ?? (await operation.fs.readText(to))
      } catch {
        operation.assertCurrent()
        // Binary files are indexed by path, without text.
        content = ''
      }

      await publish([{ ...payload, content }, ...open, ...studioChanges])
    })
    operation.assertCurrent()
    publisher.markProjectIndexDirty()
    void publisher.refreshGitStatus?.()
  }

  /**
   * A rename, move or delete the user asked for on the file itself. The files
   * naming it follow it; a rename that starts from a name in the source brings
   * its own reference edits and uses {@link applyExplorerMutation}.
   */
  async function applyUserMutation(payload: EntryChange) {
    if (payload.kind !== 'rename') return applyExplorerMutation(payload)
    const command = begin()
    const { isCurrent, assertCurrent } = command.operation
    const warn = (description: string) =>
      toast.add({ title: 'References were not updated', description, color: 'warning' })
    let updateReferences: (() => Promise<boolean>) | undefined
    let failure: unknown
    try {
      updateReferences = await updateFileReferences(payload.path, payload.to)
    } catch (err) {
      failure = err
    }
    assertCurrent()
    let hasMoved = false
    try {
      await applyExplorerMutation(payload, command, () => {
        hasMoved = true
      })
    } finally {
      if (hasMoved && isCurrent()) {
        try {
          if (updateReferences && !(await updateReferences()))
            failure = `Files that changed in the meantime still name “${payload.path}”.`
        } catch (error) {
          failure = error
        }
        if (failure && isCurrent())
          warn(failure instanceof Error ? failure.message : String(failure))
      }
    }
  }

  return { applyExplorerMutation, applyUserMutation }
}
