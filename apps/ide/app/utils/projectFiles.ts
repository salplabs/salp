import { FileChangedError, hasUnsavedResourceChanges } from '@salplabs/ide-core/workspace'
import type { AssetKind } from '@salplabs/asset-source'
import { parseJsonc } from '@salplabs/ide-runtime/browser'
import { validJsonSource } from '~/workbench/resources/parsedValue'
import { readSource } from '~/workbench/editor/sourceText'
import { mapConcurrent } from '@salplabs/task-queue'
import { ensureProjectParentDirectories } from './projectAssetWriter'
import { dispatchWorkspaceMutations, type WorkspaceMutation } from './workspaceEvents'
import { isNotFound } from '~/utils/notFound'
import type { IdeDocuments } from '~/composables/useIdeDocuments'
import type { ProjectOperation, CaptureFileChangeNotifications } from './projectOperation'

/**
 * Publishes file changes to the language server, previews, watch build, project index and Git
 * status.
 */
export type ProjectFilePublisher = {
  captureFileChangeNotifications: CaptureFileChangeNotifications
  emitAssetChange(change: { path: string; kind: AssetKind; content?: Uint8Array }): void
  scheduleWatchBuild(path?: string): void
  markProjectIndexDirty(): void
  refreshGitStatus?: () => Promise<unknown>
}

/**
 * Reads a file for an edit. `isCurrent` returns false once the project, the open document or its
 * text has changed.
 */
export async function readForEdit(
  operation: ProjectOperation,
  documents: Pick<IdeDocuments, 'getResource'>,
  path: string,
  optional = false
) {
  const resource = documents.getResource(path)
  let source: string | null
  try {
    source = await operation.readText(path)
  } catch (cause) {
    if (!optional || !isNotFound(cause)) throw cause
    source = null
  }
  const revision = resource?.snapshot().revision
  const isCurrent = () => {
    if (!operation.isCurrent() || documents.getResource(path) !== resource) return false
    const now = resource?.snapshot()
    return !now || (!now.sourceConflict && now.revision === revision && now.source === source)
  }
  if (!isCurrent()) throw new FileChangedError(path)
  return { resource, source, revision, isCurrent }
}

const unsavedChanges = (path: string) =>
  new Error(`${path} has unsaved changes. Save or revert them first.`)

/**
 * Edits a JSON file and saves it, through the editor's document if the file is open. Throws if that
 * has unsaved changes.
 */
export async function editProjectJson(
  operation: ProjectOperation,
  documents: Pick<IdeDocuments, 'getResource'>,
  path: string,
  edit: (source: string, value: unknown) => string,
  save: (file: { path: string; content: string; closedSource?: string }) => Promise<boolean>
) {
  const target = await readForEdit(operation, documents, path)
  const { resource, revision } = target
  const source = target.source!
  const content = edit(source, await operation.run(() => parseJsonc(source)))
  const unsaved = () => resource?.snapshot().dirty === true
  const isCurrent = () => target.isCurrent() && !unsaved()
  const failed = () => new Error(`Could not update ${path}. Check the open file and try again.`)
  if (!target.isCurrent()) throw failed()
  if (source === content) return
  if (unsaved()) throw unsavedChanges(path)
  let saved: boolean
  if (resource) {
    if (!(await resource.commit(content, { isCurrent }))) throw failed()
    // Save exactly the committed revision, because the user can type while the commit is published.
    saved = await operation.run(() => resource.save({ revision: revision! + 1, source: content }))
  } else {
    if (!validJsonSource(readSource(content).normalized)) throw failed()
    saved = await operation.run(() => save({ path, content, closedSource: source }))
  }
  if (!saved) throw new Error(`Could not save ${path}.`)
}

export function fileEvents(
  operation: ProjectOperation,
  capture: CaptureFileChangeNotifications,
  scheduleWatch?: () => void
) {
  const notify = capture(operation)
  const sinks = {
    session: operation.project.session,
    fs: operation.fs,
    isCurrent: operation.isCurrent,
    notifyLsp: (path: string, source: string | null, revision?: number) =>
      notify(path, source, { revision }),
    notifyLspBatch: notify.batch,
    scheduleWatch
  }
  return {
    notify,
    publish: (changes: WorkspaceMutation[]) => dispatchWorkspaceMutations(sinks, changes)
  }
}

type ImportedFile = { path: string; bytes: Uint8Array }
export type EntryChange =
  | { kind: 'rename'; path: string; to: string; content?: string }
  | {
      kind: 'delete'
      path: string
      /** Whether to delete a file with unsaved changes too. Otherwise that throws. */
      discard: boolean
      isCurrent?: () => boolean
    }
  | {
      kind: 'create'
      path: string
      content: string
      parents?: readonly string[]
      mode?: 'overwrite' | 'ensure'
    }
  | { kind: 'mkdir'; path: string; parents?: readonly string[] }
  | { kind: 'copy'; path: string; to: string }
  | { kind: 'rescan'; path: string }
  | { kind: 'import'; path: string; bytes: Uint8Array; content?: string }
  | { kind: 'importMany'; path: string; files: readonly ImportedFile[] }

type Publish = (changes: WorkspaceMutation[]) => Promise<void>

/**
 * Runs a file operation and publishes the result. Throws if a new file would replace an open
 * document or unsaved changes.
 */
export function writeEntries(
  operation: ProjectOperation,
  documents: IdeDocuments,
  change: EntryChange | { kind: 'remove'; path: string },
  publish: Publish
) {
  const { controller, fs, assertCurrent } = operation
  const path = change.kind === 'copy' ? change.to : change.path
  if (change.kind === 'rename')
    return controller.renamePath(path, change.to, {
      async renameOnDisk() {
        documents.resources.assertCanMove(path, change.to)
        await fs.rename(path, change.to)
      },
      publishMutation: () => publish([change]),
      remap(from, to) {
        assertCurrent()
        documents.remapPath(from, to)
      }
    })
  if (change.kind === 'remove' || change.kind === 'delete') {
    const confirmed = change.kind === 'delete' && change.discard
    const discard = confirmed ? documents.getResource(path) : undefined
    const revision = discard?.snapshot().revision
    return controller.deletePath(path, {
      async removeOnDisk() {
        if (!confirmed && documents.hasDirtyResource(path)) throw unsavedChanges(path)
        if (change.kind === 'remove') return fs.remove(path)
        const { trashProjectPath } = await import('@salplabs/ide-runtime/browser/trash')
        await trashProjectPath(fs, path, {
          scope: operation.project.fs,
          isCurrent: () => operation.isCurrent() && (change.isCurrent?.() ?? true)
        })
      },
      publishMutation: () => publish([{ kind: 'unlink', path }]),
      closeOpen(removed) {
        assertCurrent()
        const existing = documents.getByPath(removed)
        if (!existing) return
        const unchanged =
          discard &&
          documents.getResource(path) === discard &&
          discard.snapshot().revision === revision
        if (unchanged || !documents.hasDirtyResource(removed)) documents.close(existing.id)
      }
    })
  }
  const rescan = () =>
    controller.rescan(path, {
      publishMutation: () => publish([{ kind: 'rescan', path }])
    })
  if (change.kind === 'rescan') return rescan()
  const check = (path: string) => {
    assertCurrent()
    for (const resource of documents.resources.forPath(path)) {
      if (resource.kind === 'document' || hasUnsavedResourceChanges(resource))
        throw new FileChangedError(path)
    }
  }
  if (change.kind === 'importMany') {
    const { files } = change
    return controller.writeMany(
      files.map(file => file.path),
      async () => {
        if (fs.writeFiles) {
          for (const file of files) check(file.path)
          await fs.writeFiles(files)
        } else {
          await mapConcurrent(files, 8, file => {
            check(file.path)
            return fs.writeBytes(file.path, file.bytes)
          })
        }
        assertCurrent()
        const decoder = new TextDecoder('utf-8', { fatal: true })
        await publish(
          files.map(({ path, bytes }) => {
            let content = ''
            try {
              content = decoder.decode(bytes)
            } catch {
              // Binary files are indexed by path, without text.
            }
            return { kind: 'add', path, content }
          })
        )
      }
    )
  }
  return controller.write(path, async () => {
    check(path)
    if (change.kind === 'copy') {
      if (documents.getResource(change.path)?.snapshot().dirty) {
        const source = await readForEdit(operation, documents, change.path)
        check(path)
        if (!source.isCurrent()) throw new FileChangedError(change.path)
        await fs.createFile(path, source.source!)
        return publish([{ kind: 'add', path, content: source.source }])
      }
      await fs.copy(change.path, path)
      assertCurrent()
      return rescan()
    }
    if (change.kind === 'import') {
      await ensureProjectParentDirectories(fs, path)
      check(path)
      await fs.writeBytes(path, change.bytes)
      assertCurrent()
      return publish([{ kind: 'add', path, content: change.content }])
    }
    const mutations: WorkspaceMutation[] = []
    for (const parent of change.parents ?? []) {
      await fs.createDirectory(parent)
      mutations.push({ kind: 'mkdir', path: parent })
    }
    if (mutations.length) check(path)
    if (change.kind === 'mkdir') {
      await fs.createDirectory(path)
      mutations.push({ kind: 'mkdir', path })
    } else {
      if (change.mode === 'overwrite') await fs.writeText(path, change.content)
      else {
        try {
          await fs.createFile(path, change.content)
        } catch (error) {
          // With `ensure`, keep a file that someone created after the check.
          if (change.mode === 'ensure' && (await fs.exists(path))) return
          throw error
        }
      }
      mutations.push({ kind: 'add', path, content: change.content })
    }
    assertCurrent()
    await publish(mutations)
  })
}

/** Paths open in an editor with unsaved changes. */
export function unsavedDocumentPaths(
  documents: Pick<IdeDocuments, 'resources'>,
  paths: Iterable<string>
): string[] {
  return [...new Set(paths)].filter(path =>
    documents.resources.forPath(path).some(hasUnsavedResourceChanges)
  )
}
