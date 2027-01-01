import { SourceText } from '~/workbench/editor/sourceText'
import { isReadonlyResourcePath } from '~/workbench/resources/resourceAccess'
import type { CaptureFileChangeNotifications, ProjectLifetime } from '~/utils/projectOperation'
import { fileEvents, writeEntries } from '~/utils/projectFiles'
import type { IdeDocuments } from '../files/useIdeDocuments'
import type { LanguageOperationOwner, LanguageRequests } from '~/language/languageRequests'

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
  documents: IdeDocuments
  captureFileChangeNotifications: CaptureFileChangeNotifications
  rename(input: { kind: 'rename'; path: string; to: string; content?: string }): Promise<void>
}): LanguageCallbacks {
  const { documents } = options
  function capture(owner: LanguageOperationOwner) {
    const operation = options.lifetime.capture(owner.isCurrent)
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
      for (const { path, document } of documents.resources.documents())
        yield [path, document] as const
    },
    acquirePeek(path, content, owner) {
      if (!owner.isCurrent() || isReadonlyResourcePath(path)) return null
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
        release() {
          if (isUnsaved()) documents.resources.keep(resource)
          handle.release()
        }
      }
    },
    async openDocument(path, text, owner) {
      if (isReadonlyResourcePath(path)) return null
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
      if (isReadonlyResourcePath(path)) return false
      const operation = capture(owner)
      if (!operation?.isCurrent()) return false
      const { publish } = fileEvents(operation, options.captureFileChangeNotifications)
      try {
        await writeEntries(operation, documents, { kind: 'remove', path }, publish)
        return operation.isCurrent()
      } catch {
        return operation.isCurrent() && !!input?.ignoreIfNotExists && !documents.isDirtyNow(path)
      }
    }
  }
}

const normalizeLineEndings = (text: string) => text.replace(/\r\n?/g, '\n')
