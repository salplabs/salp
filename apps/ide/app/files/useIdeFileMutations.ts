import { isTextFilePath } from '@salplabs/ide-runtime/browser'
import type { DocumentResource } from '~/workbench/resources/editorResources'
import { mapConcurrent } from '@salplabs/task-queue'
import { findStudioMoves, kindOf, makeRoom, type PathMove } from '~/workbench/editor/studioFiles'
import { documentPathSuffix } from '~/workbench/editor/documentIdentity'
import {
  configuredWorldFilter,
  isBinaryProjectAsset,
  type WorkspaceMutation
} from './workspaceEvents'
import type { ProjectOperation } from '~/project/projectOperation'
import {
  allOrNothing,
  fileEvents,
  writeEntries,
  type EntryChange,
  type ProjectFilePublisher
} from './projectFiles'
import type { ProjectLifetime } from '~/project/projectOperation'
import type { NotificationSink } from '~/shell/notifications/notifications'
import { describeError } from './reportSave'
import type { IdeDocuments } from './useIdeDocuments'

export function useIdeFileMutations(options: {
  lifetime: ProjectLifetime
  documents: IdeDocuments
  publisher: Omit<ProjectFilePublisher, 'emitAssetChange'>
  /**
   * Finds what names `from` by path. Call what it returns after the move to make that name `to`;
   * it is false if some of it could not.
   */
  updateFileReferences: (from: string, to: string) => Promise<() => Promise<boolean>>
  toast: NotificationSink
}) {
  const { lifetime, documents, publisher, updateFileReferences, toast } = options

  async function apply(change: EntryChange, updateNames: boolean) {
    const operation = lifetime.capture()
    if (!operation) throw new Error('No project is open')
    const events = fileEvents(
      operation,
      publisher.captureFileChangeNotifications,
      publisher.scheduleWatchBuild
    )
    const { assertCurrent, isCurrent, controller, fs } = operation
    assertCurrent()
    const refresh = () => {
      assertCurrent()
      publisher.markProjectIndexDirty()
      void publisher.refreshGitStatus?.()
    }
    const warn = (description: string) =>
      toast.add({ title: 'Workspace update failed', description, color: 'warning' })
    if (change.kind !== 'rename') {
      let unread: unknown
      await writeEntries(operation, documents, change, async changes => {
        await events.publish(changes)
        if (change.kind !== 'rescan' && change.kind !== 'copy') return
        const path = change.kind === 'copy' ? change.to : change.path
        try {
          const directory = !path || (await kindOf(fs, path)) === 'directory'
          if (directory) await publishFolder(operation, documents, events.index, path)
          else await publishFiles(operation, documents, events.index, [path])
        } catch (error) {
          assertCurrent()
          unread = error
        }
      })
      refresh()
      if (unread)
        warn(`The files are in place, but some could not be read: ${describeError(unread)}`)
      return
    }

    const { path, to } = change
    let references: (() => Promise<boolean>) | undefined
    let failure: unknown
    if (updateNames) {
      try {
        references = await updateFileReferences(path, to)
      } catch (error) {
        failure = error
      }
      assertCurrent()
    }
    const { kind, moves } = await findStudioMoves(fs, path, to)
    let committed: CommittedMove | undefined
    try {
      await controller.withMoveReservation(
        path,
        to,
        async () => {
          const pairs: PathMove[] = [[path, to], ...moves]
          const releases: (() => void)[] = []
          try {
            for (const [from, target] of pairs)
              releases.push(await documents.resources.reserveMove(from, target, fs.exists))
            const movedCompanions = await moveOnDisk(operation, pairs)
            assertCurrent()
            const open = documents.resources.documentsWithin(path).map(document => ({
              document,
              path: document.path,
              to: to + documentPathSuffix(document.path, path)
            }))
            committed = { ...change, directory: kind === 'directory', movedCompanions, open }
            controller.sources.invalidate(path)
            controller.sources.invalidate(to)
          } finally {
            for (const release of releases) release()
          }
          // No tab may open between releasing the destinations and moving the documents.
          documents.remapPath(path, to, moves)
          await publishMove(operation, documents, events, committed)
          assertCurrent()
        },
        moves.flat()
      )
    } catch (error) {
      if (!committed || !isCurrent()) throw error
      const description = `Filesystem rename succeeded (${path} → ${to}) but workspace update failed: ${describeError(error)}`
      if (!updateNames) throw new Error(description, { cause: error })
      warn(description)
    } finally {
      if (committed && isCurrent()) refresh()
      // Reference edits may save files. They run after the holds end, even if publication failed.
      if (committed && updateNames && isCurrent()) {
        try {
          if (references && !(await references()))
            failure = `Files that changed in the meantime still name “${committed.path}”.`
        } catch (error) {
          failure = error
        }
        if (failure && isCurrent())
          toast.add({
            title: 'References were not updated',
            description: describeError(failure),
            color: 'warning'
          })
      }
    }
  }

  return {
    // A rename from the language service already has its own reference edits.
    applyExplorerMutation: (change: EntryChange) => apply(change, false),
    applyUserMutation: (change: EntryChange) => apply(change, true)
  }
}

type Rename = Extract<EntryChange, { kind: 'rename' }>
type CommittedMove = Readonly<
  Rename & {
    directory: boolean
    movedCompanions: readonly PathMove[]
    open: readonly { path: string; to: string; document: DocumentResource }[]
  }
>

async function moveOnDisk(operation: ProjectOperation, pairs: readonly PathMove[]) {
  const { fs } = operation
  const movedCompanions: PathMove[] = []
  await allOrNothing(operation, async steps => {
    for (const pair of pairs) {
      const [from, target] = pair
      if (pair !== pairs[0]) {
        if (!(await fs.exists(from))) continue
        await makeRoom(steps, pair)
        movedCompanions.push(pair)
      }
      await fs.rename(from, target)
      steps.done(() => operation.project.fs.rename(target, from))
    }
  })
  return movedCompanions
}

async function publishMove(
  operation: ProjectOperation,
  documents: IdeDocuments,
  { publish, index }: ReturnType<typeof fileEvents>,
  move: CommittedMove
) {
  const { path, to, open, directory } = move
  const studioChanges = move.movedCompanions.flatMap(([from, target]): WorkspaceMutation[] => [
    { kind: 'unlink', path: from },
    { kind: 'rescan', path: target }
  ])
  if (!directory && !open.length) {
    let content: string
    try {
      content = move.content ?? (await readIndexText(operation, to))
    } catch (error) {
      operation.assertCurrent()
      await publish([{ kind: 'unlink', path }, { kind: 'rescan', path: to }, ...studioChanges])
      throw error
    }
    return publish([{ kind: 'rename', path, to, content }, ...studioChanges])
  }
  // Saves wait for this reservation. Flush only edits and read their text in the session turn.
  await operation.run(() => Promise.all(open.map(({ document }) => document.flushEdits())))
  const scans: WorkspaceMutation[] = directory
    ? [
        { kind: 'rescan', path },
        { kind: 'rescan', path: to }
      ]
    : []
  await publish([
    ...scans,
    ...open.map(({ path, to, document }): WorkspaceMutation => ({
      kind: 'rename',
      path,
      to,
      document
    })),
    ...studioChanges
  ])
  if (!directory) return
  await index([{ path, source: null }])
  await publishFolder(operation, documents, index, to, new Set(open.map(file => file.to)))
}

/** Index readable files first so a locked folder cannot hide its siblings. */
async function publishFolder(
  operation: ProjectOperation,
  documents: IdeDocuments,
  index: ReturnType<typeof fileEvents>['index'],
  path: string,
  published?: ReadonlySet<string>
) {
  const { fs, assertCurrent } = operation
  const files: string[] = []
  const retry: string[] = []
  const failures: unknown[] = []
  async function visit(folder: string, retrying = false) {
    let entries
    try {
      entries = await fs.list(folder)
    } catch (error) {
      assertCurrent()
      if (retrying) failures.push(error)
      else retry.push(folder)
      return
    }
    for (const entry of entries) {
      if (entry.kind === 'directory') await visit(entry.path)
      else if (!published?.has(entry.path)) files.push(entry.path)
    }
  }
  await visit(path)
  await publishFiles(operation, documents, index, files, failures)
  if (retry.length) {
    files.length = 0
    for (const folder of retry) await visit(folder, true)
    await publishFiles(operation, documents, index, files, failures)
  }
  if (failures.length) throw failures[0]
}

async function readIndexText(operation: ProjectOperation, path: string) {
  if (isBinaryProjectAsset(path)) return ''
  try {
    return await operation.fs.readText(path)
  } catch {
    operation.assertCurrent()
    // Desktop text reads also reject unknown binary formats. Index those by path.
    if (
      !isTextFilePath(path) &&
      !/\.(?:[cm]?[jt]sx?|layers|md|ya?ml|toml|css|html|xml|glsl|molang)$/i.test(path)
    )
      return ''
    return operation.fs.readText(path)
  }
}

/** Tell the language index about files that appeared on disk. */
async function publishFiles(
  operation: ProjectOperation,
  documents: IdeDocuments,
  index: ReturnType<typeof fileEvents>['index'],
  paths: readonly string[],
  failures?: unknown[]
) {
  // World databases hold many large files the index has no use for.
  const isWorld = await configuredWorldFilter(operation.fs, paths)
  operation.assertCurrent()
  const files = paths.filter(path => !isWorld(path))
  for (let offset = 0; offset < files.length; offset += 64) {
    const batch = await mapConcurrent(files.slice(offset, offset + 64), 8, async path => {
      let source: string
      try {
        source = await readIndexText(operation, path)
      } catch (error) {
        operation.assertCurrent()
        if (!failures) throw error
        failures.push(error)
        return
      }
      const resource = !isBinaryProjectAsset(path) && documents.getResource(path)
      if (resource)
        try {
          await operation.run(() => resource.flushEdits())
          return { path, source, document: resource }
        } catch {
          operation.assertCurrent() // Keep disk text if the editor failed to flush.
        }
      return { path, source }
    })
    const changes = batch.filter(change => change !== undefined)
    if (changes.length) await index(changes)
  }
}
