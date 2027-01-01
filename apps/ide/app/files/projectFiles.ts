import { FileChangedError, hasUnsavedResourceChangesNow } from '@salplabs/ide-core/workspace'
import type { AssetKind } from '@salplabs/asset-source'
import { parseJsonc } from '@salplabs/ide-runtime/browser'
import type { DiscardedEdits } from '~/workbench/resources/discardedEdits'
import { mapConcurrent } from '@salplabs/task-queue'
import { ensureProjectParentDirectories } from './projectAssetWriter'
import {
  findStudioMoves,
  makeRoom,
  type FileSteps,
  type PathMove
} from '~/workbench/editor/studioFiles'
import {
  configuredWorldFilter,
  isBinaryProjectAsset,
  dispatchWorkspaceMutations,
  type WorkspaceMutation
} from './workspaceEvents'
import { isNotFound } from './notFound'
import type { IdeDocuments } from './useIdeDocuments'
import { documentPathSuffix } from '~/workbench/editor/documentIdentity'
import {
  turnsOf,
  type CaptureFileChangeNotifications,
  type FileChangeNotifications,
  type ProjectLifetime,
  type ProjectOperation
} from '~/project/projectOperation'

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
 * Edits a JSON file and saves it through its document, which is opened for that if the file is
 * closed. Throws if the file has unsaved changes.
 */
export async function editProjectJson(
  operation: ProjectOperation,
  documents: Pick<IdeDocuments, 'getResource' | 'resources'>,
  path: string,
  edit: (source: string, value: unknown) => string
) {
  const target = await readForEdit(operation, documents, path)
  const source = target.source!
  const content = edit(source, await operation.run(() => parseJsonc(source)))
  const failed = () => new Error(`Could not update ${path}. Check the open file and try again.`)
  if (!target.isCurrent()) throw failed()
  if (source === content) return
  if (target.resource?.snapshot().dirty) throw unsavedChanges(path)
  const handle = documents.resources.acquireDocument(path, { initialSource: source })
  const document = handle.resource
  try {
    await document.flushEdits()
    const { revision } = document.snapshot()
    const isCurrent = () => {
      const now = document.snapshot()
      return (
        operation.isCurrent() &&
        now.revision === revision &&
        now.source === source &&
        !now.dirty &&
        !now.sourceConflict
      )
    }
    if (!(await document.commit(content, { isCurrent }))) throw failed()
    // Save exactly the committed revision, because the user can type while the commit is published.
    const expected = { revision: revision + 1, source: content }
    if (!(await operation.run(() => document.save(expected))))
      throw new Error(`Could not save ${path}.`)
  } catch (cause) {
    // Nobody would see that a file they haven't opened has unsaved changes.
    if (!target.resource && handle.references() === 1) await document.revert().catch(() => false)
    throw cause
  } finally {
    handle.release()
  }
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
    /** Calls a function for the changes when the session gets them, so that it can read new texts. */
    publish: (changes: WorkspaceMutation[] | (() => WorkspaceMutation[])) =>
      turnsOf(operation.project.session).enqueue(() =>
        dispatchWorkspaceMutations(sinks, typeof changes === 'function' ? changes() : changes)
      )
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
  documents: IdeDocuments,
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
          const resource = documents.getResource(path)
          await operation.run(() => resource?.flushEdits())
          source = resource?.snapshot().source ?? saved
        }
      } catch {
        operation.assertCurrent() /* Binary assets remain path-only. */
      }
      return { path, source }
    })
    if (notify.batch) await operation.run(() => notify.batch!(changes))
    else for (const change of changes) await operation.run(() => notify(change.path, change.source))
  }
}

async function publishMove(
  operation: ProjectOperation,
  documents: IdeDocuments,
  change: Extract<EntryChange, { kind: 'rename' }>,
  { publish, notify }: ReturnType<typeof fileEvents>,
  studioChanges: WorkspaceMutation[]
) {
  operation.assertCurrent()
  const { path: from, to } = change
  const moved = await listFolder(operation, to)
  // The open files have moved already. Saves wait for the move, so this can't wait for them.
  const open = documents.resources.documentsWithin(to)
  await operation.run(() => Promise.all(open.map(document => document.flushEdits())))
  const openChanges = () =>
    open.map((document): WorkspaceMutation & { to: string } => ({
      kind: 'rename',
      path: `${from}${documentPathSuffix(document.path, to)}`,
      to: document.path,
      content: document.snapshot().source
    }))
  if (moved) {
    await publish(() => [
      { kind: 'rescan', path: from },
      { kind: 'rescan', path: to },
      ...openChanges(),
      ...studioChanges
    ])
    await operation.run(() => notify(from, null))
    const published = new Set(open.map(document => document.path))
    await publishFiles(
      operation,
      documents,
      notify,
      moved.filter(path => !published.has(path))
    )
    return
  }
  if (open.length) return publish(() => [...openChanges(), ...studioChanges])

  let content: string
  try {
    content = change.content ?? (await operation.fs.readText(to))
  } catch {
    operation.assertCurrent()
    // Binary files are indexed by path, without text.
    content = ''
  }
  await publish([{ ...change, content }, ...studioChanges])
}

async function moveEntry(
  operation: ProjectOperation,
  documents: IdeDocuments,
  change: Extract<EntryChange, { kind: 'rename' }>,
  events: ReturnType<typeof fileEvents>,
  onMoved?: () => void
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
        publishMove(
          operation,
          documents,
          change,
          events,
          moved.flatMap(([from, to]): WorkspaceMutation[] => [
            { kind: 'unlink', path: from },
            { kind: 'rescan', path: to }
          ])
        ),
      remap(from, to) {
        assertCurrent()
        release()
        documents.remapPath(from, to, studioMoves)
        onMoved?.()
      }
    })
  } finally {
    release()
  }
}

/** Throws if the file is open as text, or has unsaved changes in another editor. */
function assertReplaceable(operation: ProjectOperation, documents: IdeDocuments, path: string) {
  operation.assertCurrent()
  for (const resource of documents.resources.forPath(path)) {
    if (resource.kind === 'document' || hasUnsavedResourceChangesNow(resource))
      throw new FileChangedError(path)
  }
}

/** The unsaved contents of all files in `folder`, which can also be one file. */
function unsavedContents(
  { controller }: ProjectOperation,
  { resources }: IdeDocuments,
  folder: string
) {
  const texts = resources.documentsWithin(folder).flatMap(document => {
    const { dirty, source } = document.snapshot()
    return dirty ? [{ path: document.path, content: source }] : []
  })
  const binaries = controller.sources.capture(path => documentPathSuffix(path, folder) !== null)
  return [...texts, ...binaries.map(({ path, bytes }) => ({ path, content: bytes }))]
}

/** Copies a file or folder as the editors show it, with its curves and layers. */
async function copyEntry(
  operation: ProjectOperation,
  documents: IdeDocuments,
  { path, to }: Extract<EntryChange, { kind: 'copy' }>,
  publish: Publish
): Promise<void> {
  const { fs } = operation
  const studioMoves = await findStudioMoves(fs, path, to)
  const moves: PathMove[] = [[path, to], ...studioMoves]
  // A file that is still being saved would be copied with its old or only part of its new text.
  const open = moves.flatMap(([from]) => documents.resources.within(from))
  await Promise.allSettled(open.map(resource => resource.flush?.()))
  for (const [, target] of moves) assertReplaceable(operation, documents, target)
  const copied: string[] = []
  await allOrNothing(operation, async steps => {
    for (const move of moves) {
      const [from, target] = move
      const unsaved = unsavedContents(operation, documents, from)
      const isOnDisk = from === path || (await fs.exists(from))
      if (!isOnDisk && !unsaved.length) continue
      if (from !== path) await makeRoom(steps, move)
      if (isOnDisk) await fs.copy(from, target)
      steps.done(() => operation.project.fs.remove(target))
      for (const { path, content } of unsaved) {
        const file = target + documentPathSuffix(path, from)
        await ensureProjectParentDirectories(fs, file)
        if (typeof content === 'string') await fs.writeText(file, content)
        else await fs.writeBytes(file, content)
      }
      copied.push(target)
    }
    operation.assertCurrent()
  })
  await operation.controller.rescan(to, {
    publishMutation: () => publish(copied.map(path => ({ kind: 'rescan', path })))
  })
}

/**
 * Runs a file operation and publishes the result. Throws if a new file would replace an open
 * document or unsaved changes.
 */
export function writeEntries(
  operation: ProjectOperation,
  documents: IdeDocuments,
  change: Exclude<EntryChange, { kind: 'rename' }> | { kind: 'remove'; path: string },
  publish: Publish
) {
  const { controller, fs, assertCurrent } = operation
  const path = change.kind === 'copy' ? change.to : change.path
  if (change.kind === 'remove' || change.kind === 'delete') {
    const discarded = change.kind === 'delete' ? change.discarded : undefined
    return controller.deletePath(path, {
      async removeOnDisk() {
        const unsaved = documents.unsavedWork
          .filesNow({ paths: [path] })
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
        documents.closeDeleted(path, discarded)
      }
    })
  }
  if (change.kind === 'rescan')
    return controller.rescan(path, { publishMutation: () => publish([{ kind: 'rescan', path }]) })
  const check = (path: string) => assertReplaceable(operation, documents, path)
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
    if (change.kind === 'copy') return copyEntry(operation, documents, change, publish)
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
    documents.resources.forPath(path).some(hasUnsavedResourceChangesNow)
  )
}

export function createEntryWriter(
  lifetime: ProjectLifetime,
  documents: IdeDocuments,
  publisher: Omit<ProjectFilePublisher, 'emitAssetChange'>
) {
  function begin() {
    const operation = lifetime.capture()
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
    if (payload.kind === 'rename') await moveEntry(operation, documents, payload, events, onMoved)
    else
      await writeEntries(operation, documents, payload, async changes => {
        await publish(changes)
        if (payload.kind !== 'rescan' && payload.kind !== 'copy') return
        const path = payload.kind === 'copy' ? payload.to : payload.path
        await publishFiles(
          operation,
          documents,
          notify,
          (await listFolder(operation, path)) ?? [path]
        )
      })
    operation.assertCurrent()
    publisher.markProjectIndexDirty()
    void publisher.refreshGitStatus?.()
  }

  return { begin, applyExplorerMutation }
}
