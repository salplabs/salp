import type { DocumentResource } from '~/workbench/resources/editorResources'
import { mapConcurrent } from '@salplabs/task-queue'
import { findStudioMoves, kindOf, makeRoom, type PathMove } from '~/workbench/editor/studioFiles'
import { documentPathSuffix } from '~/workbench/editor/documentIdentity'
import {
  configuredWorldFilter,
  isBinaryProjectAsset,
  type WorkspaceMutation
} from './workspaceEvents'
import type { FileChangeNotifications, ProjectOperation } from '~/project/projectOperation'
import {
  allOrNothing,
  fileEvents,
  writeEntries,
  type EntryChange,
  type ProjectFilePublisher
} from './projectFiles'
import type { ProjectLifetime } from '~/project/projectOperation'
import type { NotificationSink } from '~/shell/notifications/notifications'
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
    if (change.kind !== 'rename') {
      await writeEntries(operation, documents, change, async changes => {
        await events.publish(changes)
        if (change.kind !== 'rescan' && change.kind !== 'copy') return
        const path = change.kind === 'copy' ? change.to : change.path
        const directory = !path || (await kindOf(fs, path)) === 'directory'
        if (directory) await publishFolder(operation, documents, events.notify, path)
        else await publishFiles(operation, documents, events.notify, [path])
      })
      return refresh()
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
    const plan: MovePlan = {
      ...change,
      directory: kind === 'directory',
      companions: moves,
      open: openMoves(documents, change)
    }
    let committed: CommittedMove | undefined
    try {
      await controller.withMoveReservation(
        path,
        to,
        async () => {
          committed = await commitMove(operation, documents, plan)
          try {
            await publishMove(operation, documents, events, committed)
            assertCurrent()
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error)
            throw new Error(
              `Filesystem rename succeeded (${path} → ${to}) but workspace update failed: ${detail}`,
              { cause: error }
            )
          }
        },
        plan.companions.flat()
      )
      refresh()
    } finally {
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
            description: failure instanceof Error ? failure.message : String(failure),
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

type MovePlan = Readonly<
  Extract<EntryChange, { kind: 'rename' }> & {
    directory: boolean
    companions: readonly PathMove[]
    open: readonly OpenMove[]
  }
>

type OpenMove = Readonly<{ path: string; to: string; document: DocumentResource }>
type CommittedMove = MovePlan & { readonly movedCompanions: readonly PathMove[] }

// Recheck before remapping because a tab can open or close while the disk is busy.
function openMoves(
  documents: IdeDocuments,
  { path, to }: Pick<MovePlan, 'path' | 'to'>,
  planned?: readonly OpenMove[]
) {
  return documents.resources.documentsWithin(path).map((document, index) => {
    const pair = planned?.[index]
    if (pair?.document === document && pair.path === document.path) return pair
    return { path: document.path, to: to + documentPathSuffix(document.path, path), document }
  })
}

async function commitMove(
  operation: ProjectOperation,
  documents: IdeDocuments,
  plan: MovePlan
): Promise<CommittedMove> {
  const { fs } = operation
  const { path, to, companions } = plan
  const releases: (() => void)[] = []
  const movedCompanions: PathMove[] = []
  try {
    const pairs: PathMove[] = [[path, to], ...companions]
    for (const [from, target] of pairs)
      releases.push(await documents.resources.reserveMove(from, target, fs.exists))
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
    operation.assertCurrent()
    operation.controller.sources.invalidate(path)
    operation.controller.sources.invalidate(to)
  } finally {
    for (const release of releases) release()
  }
  // Release destinations and move all open files in the same synchronous turn.
  const result = { ...plan, movedCompanions, open: openMoves(documents, plan, plan.open) }
  documents.remapPath(result.path, result.to, result.companions)
  return result
}

async function publishMove(
  operation: ProjectOperation,
  documents: IdeDocuments,
  { publish, notify }: ReturnType<typeof fileEvents>,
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
      content = move.content ?? (await operation.fs.readText(to))
    } catch {
      operation.assertCurrent()
      content = ''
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
  await publish(() => [
    ...scans,
    ...open.map(({ path, to, document }): WorkspaceMutation => ({
      kind: 'rename',
      path,
      to,
      content: document.snapshot().source
    })),
    ...studioChanges
  ])
  if (!directory) return
  await operation.run(() => notify(path, null))
  await publishFolder(operation, documents, notify, to, new Set(open.map(file => file.to)))
}

/** Index readable files first so a locked folder cannot hide its siblings. */
async function publishFolder(
  operation: ProjectOperation,
  documents: IdeDocuments,
  notify: FileChangeNotifications,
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
  await publishFiles(operation, documents, notify, files)
  if (!retry.length) return
  files.length = 0
  for (const folder of retry) await visit(folder, true)
  await publishFiles(operation, documents, notify, files)
  if (failures.length) throw failures[0]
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
          source = await operation.fs.readText(path)
          const resource = documents.getResource(path)
          await operation.run(() => resource?.flushEdits())
          source = resource?.snapshot().source ?? source
        }
      } catch {
        operation.assertCurrent() // Keep the disk text if the editor failed to flush.
      }
      return { path, source }
    })
    if (notify.batch) await operation.run(() => notify.batch!(changes))
    else for (const change of changes) await operation.run(() => notify(change.path, change.source))
  }
}
