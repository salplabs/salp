import type { Accessor } from '@solidjs/signals'
import { isReadonlyResourcePath } from '~/workbench/resources/resourceAccess'
import type { OpenedProject } from '@salpland/ide-runtime/protocol'
import { normalizeLineEndings } from '~/workbench/codemirror/runtime/textChanges'
import {
  captureProjectOperation,
  type CaptureFileChangeNotifications
} from '~/utils/projectOperation'
import { dispatchWorkspaceMutations } from '~/utils/workspaceEvents'
import type { IdeDocuments } from './useIdeDocuments'
import type { LanguageOperationOwner, UseLanguageServiceOptions } from './useLanguageService'

type LanguageCallbacks = Pick<
  UseLanguageServiceOptions,
  'loadFile' | 'displayFile' | 'applyFileUpdate' | 'renameFile' | 'createFile' | 'deleteFile'
>

/** Storage and canonical document callbacks belong to the requesting LSP owner. */
export function createProjectLanguageOperations(options: {
  project: Accessor<OpenedProject | null>
  documents: IdeDocuments
  captureFileChangeNotifications: CaptureFileChangeNotifications
  showEditor(): void
  rename(input: { kind: 'rename'; path: string; to: string; content?: string }): Promise<void>
}): LanguageCallbacks {
  const { documents } = options
  function capture(owner: LanguageOperationOwner) {
    const operation = captureProjectOperation(() => options.project(), documents, owner.isCurrent)
    return operation?.project === owner.project ? operation : null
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
    async displayFile(path, content, owner) {
      const operation = capture(owner)
      if (!operation?.isCurrent()) return
      try {
        const text = content ?? (await operation.readText(path))
        operation.assertCurrent()
        options.showEditor()
        operation.assertCurrent()
        documents.open({
          path,
          content: text,
          dirty: documents.getResource(path)?.dirty.value ?? false,
          preview: true
        })
      } catch (error) {
        if (operation.isCurrent()) throw error
      }
    },
    async applyFileUpdate(path, content, base, owner) {
      if (isReadonlyResourcePath(path)) return
      const operation = capture(owner)
      if (!operation?.isCurrent()) return
      try {
        if (!documents.getByPath(path) || !documents.getResource(path)) {
          // A closed file opens as the edit found it, so the edit is an unsaved
          // change and saving it compares against the right version on disk.
          const disk = await operation.readText(path)
          operation.assertCurrent()
          if (!documents.getResource(path))
            documents.open({
              path,
              content: normalizeLineEndings(disk) === base ? disk : base,
              preview: false,
              activate: false
            })
        }
        const opened = documents.getResource(path)
        await operation.run(() => opened!.commitSource(content))
        const document = documents.getByPath(path)
        if (document) documents.pin(document.id)
      } catch {
        // The file or its project closed before the edit landed.
      }
    },
    async renameFile(oldPath, newPath, content, owner) {
      if (isReadonlyResourcePath(oldPath) || isReadonlyResourcePath(newPath)) return false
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
      if (isReadonlyResourcePath(path)) return false
      const operation = capture(owner)
      if (!operation?.isCurrent()) return false
      const notify = options.captureFileChangeNotifications()
      try {
        if (input?.overwrite) await operation.fs.writeText(path, '')
        else await operation.fs.createFile(path, '')
      } catch {
        const exists = !input?.overwrite && operation.fs.exists(path).catch(() => false)
        return (await exists) && input?.ignoreIfExists ? 'ignored' : false
      }
      try {
        await dispatchWorkspaceMutations(
          {
            session: operation.project.session,
            fs: operation.fs,
            isCurrent: operation.isCurrent,
            notifyLsp: (changedPath, source, revision) => notify(changedPath, source, { revision })
          },
          [{ kind: 'add', path, content: '' }]
        )
      } catch (error) {
        // The file already exists on disk. A failed notification must not cause
        // the language client to abandon the edit that fills the new file.
        if (operation.isCurrent()) console.warn('[salp] Could not publish file creation.', error)
      }
      return operation.isCurrent()
    },
    async deleteFile(path, input, owner) {
      if (isReadonlyResourcePath(path)) return false
      const operation = capture(owner)
      if (!operation?.isCurrent()) return false
      const notify = options.captureFileChangeNotifications()
      try {
        await operation.controller.deletePath(path, {
          removeOnDisk: () => operation.fs.remove(path),
          publishMutation: () =>
            dispatchWorkspaceMutations(
              {
                session: operation.project.session,
                fs: operation.fs,
                isCurrent: operation.isCurrent,
                notifyLsp: (changedPath, source, revision) =>
                  notify(changedPath, source, { revision })
              },
              [{ kind: 'unlink', path }]
            ),
          closeOpen(removed) {
            operation.assertCurrent()
            const existing = documents.getByPath(removed)
            if (existing) documents.close(existing.id)
          }
        })
        return operation.isCurrent()
      } catch {
        return operation.isCurrent() && !!input?.ignoreIfNotExists
      }
    }
  }
}
