import type { WorkspaceMove } from '@salplabs/ide-core/workspace'
import type { NotificationSink } from '~/shell/notifications/notifications'
import type { ProjectOperation } from '~/project/projectOperation'
import { SourceText } from '~/workbench/editor/sourceText'
import type { CaptureFileChangeNotifications, ProjectLifetime } from '~/project/projectOperation'
import { fileEvents, writeEntries } from '~/files/projectFiles'
import type { WorkspaceDocuments } from '~/files/useWorkspaceDocuments'
import type { LanguageOperationOwner, LanguageRequests } from './languageRequests'

type LanguageCallbacks = Pick<
  LanguageRequests,
  | 'loadFile'
  | 'acquirePeek'
  | 'documentOf'
  | 'workspaceDocuments'
  | 'openDocument'
  | 'applyTextEdits'
  | 'renameFile'
  | 'createFile'
  | 'deleteFile'
>

/** Storage and canonical document callbacks belong to the requesting LSP owner. */
export function createProjectLanguageOperations(options: {
  lifetime: ProjectLifetime
  documents: WorkspaceDocuments
  captureFileChangeNotifications: CaptureFileChangeNotifications
  fileListChanged(): void
  toast: NotificationSink
  dropFile(path: string): void
  rename(input: { kind: 'rename'; path: string; to: string; content?: string }): Promise<void>
}): LanguageCallbacks {
  const { documents } = options
  function capture(owner: LanguageOperationOwner) {
    const operation = options.lifetime.capture(owner.isCurrent)
    return operation?.project === owner.project ? operation : null
  }
  // The project owns history across language server restarts. Resolve the client on each move.
  function fileStep(operation: ProjectOperation, { from, to }: WorkspaceMove) {
    let path = from
    return async (direction: 'undo' | 'redo') => {
      const target = direction === 'undo' ? from : to
      if (target === path || !operation.isCurrent()) return false
      try {
        if (documents.resources.isReadonly(path) || documents.resources.isReadonly(target))
          throw new Error('The file is read-only.')
        if (path.toLowerCase() !== target.toLowerCase() && (await operation.fs.exists(target)))
          throw new Error('The destination already exists.')
        await operation.run(() => options.rename({ kind: 'rename', path, to: target }))
        options.dropFile(path)
        path = target
        return true
      } catch (error) {
        if (operation.isCurrent())
          options.toast.add({
            title: 'Could not move file',
            description: `${path} → ${target}: ${error instanceof Error ? error.message : String(error)}`,
            color: 'warning'
          })
        return false
      }
    }
  }
  return {
    async loadFile(path, owner) {
      const operation = capture(owner)
      if (!operation?.isCurrent()) return null
      try {
        return { path, content: await operation.readText(path) }
      } catch {
        return null
      }
    },
    documentOf: path => documents.getResource(path)?.document,
    *workspaceDocuments() {
      for (const { path, document } of documents.resources.documents())
        yield [path, document] as const
    },
    acquirePeek(path, content, owner) {
      if (!owner.isCurrent() || documents.resources.isReadonly(path)) return null
      // An open target already has its text and undo history. Never recreate
      // it if it closed between showing the preview and acquiring this lease.
      if (content === undefined && !documents.getResource(path)) return null
      // A tab may close while its preview still has focus.
      const handle = documents.resources.acquireDocument(path, { initialSource: content })
      const { resource } = handle
      const isUnsaved = () => owner.isCurrent() && resource.snapshot().dirty
      return {
        document: resource.document,
        retainUnsaved() {
          const { path } = resource
          if (!isUnsaved() || documents.getResource(path) !== resource) return
          if (documents.groupStore.sourceTabs(path).length) documents.pinFile(path)
          else documents.open({ path, activate: false, preview: false })
        },
        release: handle.release
      }
    },
    async openDocument(path, text, owner) {
      if (documents.resources.isReadonly(path)) return null
      const operation = capture(owner)
      if (!operation?.isCurrent()) return null
      try {
        if (!documents.getResource(path)) {
          const disk = await operation.readText(path)
          operation.assertCurrent()
          if (!documents.getResource(path)) {
            if (normalizeLineEndings(disk) !== text) return null
            documents.open({ path, content: disk, preview: false, activate: false })
          }
        }
        documents.pinFile(path)
        return documents.getResource(path)?.document ?? null
      } catch {
        // The file or its project closed in the meantime.
        return null
      }
    },
    async applyTextEdits(edits, owner, rename) {
      const operation = options.lifetime.capture()
      if (!operation || operation.project !== owner.project || !owner.isCurrent()) return false
      const move = rename && fileStep(operation, rename)
      if (move && !(await move('redo'))) return false
      let staged = false
      try {
        const targets = new Map(
          [...edits].map(([path, edit]) => [rename?.destination(path) ?? path, edit])
        )
        if (targets.size !== edits.size || !owner.isCurrent()) return false
        const count = await operation.controller.applyPlan(
          [...targets.keys()],
          files => {
            if (!operation.isCurrent() || !owner.isCurrent()) return []
            const plan = []
            for (const { path, source } of files) {
              const { document, version, changes } = targets.get(path)!
              if (
                documents.getResource(path)?.document !== document ||
                document.version !== version ||
                !document.canEdit()
              )
                return []
              const after = new SourceText(
                document.text.edit(changes),
                source.includes('\r\n') ? '\r\n' : '\n'
              )
              plan.push({
                path,
                before: source,
                after: after.toString(),
                replacements: changes.length
              })
            }
            return plan
          },
          undefined,
          transaction => {
            staged = true
            if (move)
              transaction.restore.add(async direction => {
                await move(direction)
              })
          }
        )
        return operation.isCurrent() && count === edits.size
      } finally {
        // Publication can fail after the text and its undo step are already in place.
        if (move && !staged) await move('undo')
      }
    },
    async renameFile(oldPath, newPath, content, owner) {
      if (documents.resources.isReadonly(oldPath) || documents.resources.isReadonly(newPath))
        return false
      const operation = capture(owner)
      if (!operation?.isCurrent()) return false
      try {
        await operation.run(() =>
          options.rename({ kind: 'rename', path: oldPath, to: newPath, content })
        )
        return true
      } catch {
        return false
      }
    },
    async createFile(path, input, owner) {
      if (documents.resources.isReadonly(path)) return false
      const operation = capture(owner)
      if (!operation?.isCurrent()) return false
      const { publish } = fileEvents(operation, options.captureFileChangeNotifications)
      try {
        await writeEntries(
          operation,
          documents,
          {
            kind: 'create',
            path,
            content: '',
            mode: input?.overwrite ? 'overwrite' : undefined
          },
          async changes => {
            if (operation.isCurrent()) options.fileListChanged()
            // The file already exists, so a failed refresh must not stop the edit that fills it.
            try {
              await publish(changes)
            } catch (error) {
              if (operation.isCurrent())
                console.warn('[salp] Could not publish file creation.', error)
            }
          }
        )
        return operation.isCurrent()
      } catch {
        if (!operation.isCurrent() || input?.overwrite || !input?.ignoreIfExists) return false
        return (await operation.fs.exists(path).catch(() => false)) ? 'ignored' : false
      }
    },
    async deleteFile(path, input, owner) {
      if (documents.resources.isReadonly(path)) return false
      const operation = capture(owner)
      if (!operation?.isCurrent()) return false
      const { publish } = fileEvents(operation, options.captureFileChangeNotifications)
      try {
        await writeEntries(operation, documents, { kind: 'remove', path }, changes => {
          if (operation.isCurrent()) options.fileListChanged()
          return publish(changes)
        })
        return operation.isCurrent()
      } catch {
        return operation.isCurrent() && !!input?.ignoreIfNotExists && !documents.isDirtyNow(path)
      }
    }
  }
}

const normalizeLineEndings = (text: string) => text.replace(/\r\n?/g, '\n')
