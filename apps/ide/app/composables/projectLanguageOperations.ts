import type { Accessor } from '@solidjs/signals'
import type { DocumentResource } from '~/workbench/resources/editorResources'
import { SourceText } from '~/workbench/editor/sourceText'
import { isReadonlyResourcePath } from '~/workbench/resources/resourceAccess'
import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import {
  captureProjectOperation,
  type CaptureFileChangeNotifications
} from '~/utils/projectOperation'
import { dispatchWorkspaceMutations } from '~/utils/workspaceEvents'
import type { IdeDocuments } from './useIdeDocuments'
import type { LanguageOperationOwner, UseLanguageServiceOptions } from './useLanguageService'

type LanguageCallbacks = Pick<
  UseLanguageServiceOptions,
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
  project: Accessor<OpenedProject | null>
  documents: IdeDocuments
  captureFileChangeNotifications: CaptureFileChangeNotifications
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
    documentOf: path => documents.getResource(path)?.document,
    *workspaceDocuments() {
      for (const resource of documents.resources.list()) {
        if (resource.kind !== 'document') continue
        const path = resource.sourcePaths?.[0]
        if (path) yield [path, (resource as DocumentResource<unknown>).document] as const
      }
    },
    acquirePeek(path, content, owner) {
      if (!owner.isCurrent() || isReadonlyResourcePath(path)) return null
      const existing = documents.getByPath(path)
      // An open target already has its text and undo history. Never recreate
      // it if it closed between showing the preview and acquiring this lease.
      const source =
        existing ??
        (content !== undefined && documents.openInBackground({ path, content, activate: false }))
      if (!source) return null
      const resource = documents.getResource(path)!
      // A tab may close while its preview still has focus.
      const handle = documents.resources.acquire(resource.identity, () => resource, true)
      const retainUnsaved = () => {
        if (
          !owner.isCurrent() ||
          !resource.snapshot().dirty ||
          documents.getResource(source.path) !== resource
        )
          return
        const opened = documents.getByPath(source.path)
        if (opened && documents.groupStore.referencesDocument(opened.id)) documents.pin(opened.id)
        else
          documents.open({
            path: source.path,
            content: resource.snapshot().source,
            activate: false,
            preview: false
          })
      }
      return {
        document: resource.document,
        retainUnsaved,
        release() {
          if (
            !existing &&
            owner.isCurrent() &&
            documents.getByPath(source.path) === source &&
            !documents.groupStore.referencesPath(source.path) &&
            !documents.hasDirtyResource(source.path)
          )
            documents.close(source.id)
          handle.release()
        }
      }
    },
    async openDocument(path, text, owner) {
      if (isReadonlyResourcePath(path)) return null
      const operation = capture(owner)
      if (!operation?.isCurrent()) return null
      try {
        if (!documents.getByPath(path) || !documents.getResource(path)) {
          // A closed file opens as the edit found it, so the edit is an unsaved
          // change and saving it compares against the right version on disk.
          const disk = await operation.readText(path)
          operation.assertCurrent()
          if (!documents.getResource(path))
            documents.open({
              path,
              content: normalizeLineEndings(disk) === text ? disk : text,
              preview: false,
              activate: false
            })
        }
        const opened = documents.getByPath(path)
        if (opened) documents.pin(opened.id)
        return documents.getResource(path)?.document ?? null
      } catch {
        // The file or its project closed in the meantime.
        return null
      }
    },
    async applyTextEdits(edits, owner) {
      const operation = capture(owner)
      if (!operation?.isCurrent()) return false
      const count = await operation.controller.applyPlan([...edits.keys()], files => {
        if (!operation.isCurrent()) return []
        const plan = []
        for (const { path, source } of files) {
          const { document, version, changes } = edits.get(path)!
          if (documents.getResource(path)?.document !== document || document.version !== version)
            return []
          const after = new SourceText(
            document.text.edit(changes),
            source.includes('\r\n') ? '\r\n' : '\n'
          )
          plan.push({ path, before: source, after: after.toString(), replacements: changes.length })
        }
        return plan
      })
      return operation.isCurrent() && count === edits.size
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

const normalizeLineEndings = (text: string) => text.replace(/\r\n?/g, '\n')
