import { FileChangedError, hasUnsavedResourceChanges } from '@salplabs/ide-core/workspace'
import type { AssetKind } from '@salplabs/asset-source'
import { parseJsonc } from '@salplabs/ide-runtime/browser'
import type { DiscardedEdits } from '~/workbench/resources/discardedEdits'
import { validJsonSource } from '~/workbench/resources/parsedValue'
import { documentPathSuffix } from '~/workbench/editor/documentIdentity'
import { readSource } from '~/workbench/editor/sourceText'
import { isEditableTab } from '~/workbench/editor/tabHost'
import { mapConcurrent } from '@salplabs/task-queue'
import { ensureProjectParentDirectories } from './projectAssetWriter'
import { findStudioMoves, makeRoom, type FileSteps, type PathMove } from './studioFiles'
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
      /** Unsaved changes that can be deleted, too. All others make it throw. */
      discarded?: DiscardedEdits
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

async function trashEntry(
  { fs, project }: ProjectOperation,
  path: string,
  isCurrent: () => boolean
) {
  const { trashProjectPath } = await import('@salplabs/ide-runtime/browser/trash')
  return trashProjectPath(fs, path, { scope: project.fs, isCurrent })
}

/**
 * Runs file operations that belong together. If one fails, the finished ones are taken back, newest
 * first. Another project can be open by then, so that has to go through `operation.project.fs`.
 */
async function allOrNothing(
  operation: ProjectOperation,
  work: (steps: FileSteps) => Promise<void>
): Promise<void> {
  const { fs } = operation.project
  const finished: (() => Promise<unknown>)[] = []
  try {
    await work({
      fs: operation.fs,
      async trash(path) {
        const { id } = await trashEntry(operation, path, operation.isCurrent)
        return async () => {
          const { restoreProjectTrash } = await import('@salplabs/ide-runtime/browser/trash')
          await restoreProjectTrash(fs, id, { scope: fs })
        }
      },
      done: takeBack => void finished.push(takeBack)
    })
  } catch (error) {
    const failures: unknown[] = []
    for (const takeBack of finished.reverse())
      await takeBack().catch(cause => void failures.push(cause))
    if (!failures.length) throw error
    const message = error instanceof Error ? error.message : String(error)
    throw new AggregateError(
      [error, ...failures],
      `${message} Not all files could be put back: ${failures.map(String).join(' ')}`
    )
  }
}

async function moveEntry(
  operation: ProjectOperation,
  documents: IdeDocuments,
  change: Extract<EntryChange, { kind: 'rename' }>,
  publish: Publish
): Promise<void> {
  const { controller, fs, assertCurrent } = operation
  const { path, to } = change
  const studioMoves = await findStudioMoves(fs, path, to)
  const moved: PathMove[] = []
  const releases: (() => void)[] = []
  const release = () => {
    for (const release of releases.splice(0)) release()
  }
  try {
    await controller.renamePath(path, to, {
      studioPaths: studioMoves.flat(),
      async renameOnDisk() {
        const moves: PathMove[] = [[path, to], ...studioMoves]
        for (const [from, to] of moves)
          releases.push(await documents.resources.reserveMove(from, to, path => fs.exists(path)))
        // The documents stay where they are after a failure, so all files have to as well.
        await allOrNothing(operation, async steps => {
          const rename = async (from: string, to: string) => {
            await fs.rename(from, to)
            steps.done(() => operation.project.fs.rename(to, from))
          }
          await rename(path, to)
          for (const move of studioMoves) {
            if (!(await fs.exists(move[0]))) continue
            await makeRoom(steps, move)
            await rename(...move)
            moved.push(move)
          }
        })
      },
      publishMutation: () =>
        publish([
          change,
          ...moved.flatMap(([from, to]): WorkspaceMutation[] => [
            { kind: 'unlink', path: from },
            { kind: 'rescan', path: to }
          ])
        ]),
      remap(from, to) {
        assertCurrent()
        release()
        documents.remapPath(from, to, studioMoves)
      }
    })
  } finally {
    release()
  }
}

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
  if (change.kind === 'rename') return moveEntry(operation, documents, change, publish)
  if (change.kind === 'remove' || change.kind === 'delete') {
    const discarded = change.kind === 'delete' ? change.discarded : undefined
    return controller.deletePath(path, {
      async removeOnDisk() {
        const unsaved = documents
          .unsavedWithin(path)
          .find(resource => !discarded?.includes(resource))
        if (unsaved) throw unsavedChanges(unsaved.sourcePaths?.[0] ?? path)
        if (change.kind === 'remove') return fs.remove(path)
        await trashEntry(
          operation,
          path,
          () => operation.isCurrent() && (change.isCurrent?.() ?? true)
        )
      },
      publishMutation: () => publish([{ kind: 'unlink', path }]),
      closeOpen() {
        assertCurrent()
        for (const file of documents.groupStore.listDocuments()) {
          if (documentPathSuffix(file.path, path) === null) continue
          const unsaved = documents.unsavedWithin(file.path)
          const isDiscarded =
            unsaved.length > 0 && unsaved.every(resource => discarded?.includes(resource))
          if (isDiscarded || !documents.hasDirtyResource(file.path)) documents.close(file.id)
          // Its newer edits can be saved as a new file.
          else documents.getResource(file.path)?.observeWrite(null)
        }
        // Images, structures and studios have tabs without a text document.
        for (const tab of documents.groupStore.listTabs()) {
          if (documentPathSuffix(tab.path, path) === null || !isEditableTab(tab)) continue
          if (documents.unsavedWithin(tab.path).some(file => !discarded?.includes(file))) continue
          documents.closeTab(tab.id)
          void documents.tabHost.close(tab.id)
        }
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
      // A file that is still being saved would be copied with its old or only part of its new text.
      const studioMoves = await findStudioMoves(fs, change.path, path)
      const sources = [change.path, ...studioMoves.map(([from]) => from)]
      const open = sources.flatMap(source => documents.resources.within(source))
      await Promise.allSettled(open.map(resource => resource.flush?.()))
      for (const target of [path, ...studioMoves.map(([, to]) => to)]) check(target)
      const isDraft = documents.getResource(change.path)?.snapshot().dirty === true
      let content: string | undefined
      const copied: string[] = []
      await allOrNothing(operation, async steps => {
        const copy = async ([from, to]: PathMove, draft?: string) => {
          if (draft === undefined) await fs.copy(from, to)
          else await fs.createFile(to, draft)
          steps.done(() => operation.project.fs.remove(to))
        }
        if (isDraft) {
          const source = await readForEdit(operation, documents, change.path)
          check(path)
          if (!source.isCurrent()) throw new FileChangedError(change.path)
          content = source.source!
        }
        await copy([change.path, path], content)
        for (const move of studioMoves) {
          const studioFile = isDraft ? documents.getResource(move[0])?.snapshot() : undefined
          const draft = (studioFile?.dirty && studioFile.source) || undefined
          if (!draft && !(await fs.exists(move[0]))) continue
          await makeRoom(steps, move)
          await copy(move, draft)
          copied.push(move[1])
        }
        assertCurrent()
      })
      if (content === undefined) await rescan()
      else await publish([{ kind: 'add', path, content }])
      if (copied.length) await publish(copied.map(path => ({ kind: 'rescan', path })))
      return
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
