import type { PathMove } from '@salplabs/ide-core/workspace'
import { isTextFilePath } from '@salplabs/ide-runtime/browser'
import type { DocumentResource } from '~/workbench/resources/editorResources'
import { mapConcurrent } from '@salplabs/task-queue'
import { findStudioMoves, kindOf, makeRoom } from '~/workbench/editor/studioFiles'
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
import type { WorkspaceDocuments } from './useWorkspaceDocuments'

export function useFileMutations(options: {
  lifetime: ProjectLifetime
  documents: WorkspaceDocuments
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
    const { assertCurrent, isCurrent, fs } = operation
    assertCurrent()
    const refresh = () => {
      assertCurrent()
      publisher.fileListChanged()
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
    let references: (() => Promise<boolean>) | { error: unknown } | undefined
    try {
      if (updateNames) references = await updateFileReferences(path, to)
    } catch (error) {
      references = { error }
    }
    assertCurrent()
    const move = await prepareMove(operation, documents, change)
    const result = await move.commit(events)
    if (!isCurrent()) return
    try {
      if ('error' in result) {
        const description = `Filesystem rename succeeded (${path} → ${to}) but workspace update failed: ${describeError(result.error)}`
        if (!updateNames) throw new Error(description, { cause: result.error })
        warn(description)
      }
    } finally {
      refresh()
    }

    // Reference edits can save files. Run them after the holds end, even if publication failed.
    if (!references || !isCurrent()) return
    try {
      if ('error' in references) throw references.error
      if (!(await references()))
        throw new Error(`Files that changed in the meantime still name “${path}”.`)
    } catch (error) {
      if (isCurrent())
        toast.add({
          title: 'References were not updated',
          description: describeError(error),
          color: 'warning'
        })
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
    drafts: readonly PathMove[]
    open: readonly { path: string; to: string; document: DocumentResource }[]
  }
>

/** A rejected commit leaves reference edits untouched. A returned result means disk committed. */
async function prepareMove(
  operation: ProjectOperation,
  documents: WorkspaceDocuments,
  change: Rename
) {
  const { controller, fs, assertCurrent } = operation
  const { path, to } = change
  const { directory, pairs, companions } = await findStudioMoves(fs, documents.resources, path, to)

  async function commit(events: ReturnType<typeof fileEvents>) {
    let onDisk = false
    async function move() {
      const release = await documents.resources.reserveMove(pairs, fs.exists)
      let movedCompanions: readonly PathMove[]
      let open: CommittedMove['open'] = []
      let drafts: readonly PathMove[] = []
      const errors: unknown[] = []
      // A failed observer must not prevent the session from retiring the old paths.
      function update(run: () => void) {
        assertCurrent()
        try {
          run()
        } catch (error) {
          errors.push(error)
        }
      }
      try {
        movedCompanions = await moveOnDisk(operation, pairs)
        assertCurrent()
        onDisk = true
        update(() => {
          open = documents.resources.documentsWithin(path).map(document => ({
            document,
            path: document.path,
            to: to + documentPathSuffix(document.path, path)
          }))
        })
        update(() => controller.sources.invalidate(path))
        update(() => controller.sources.invalidate(to))
      } finally {
        release()
      }
      update(() => {
        const result = documents.remapPath(path, to, companions)
        drafts = result.drafts
        errors.push(...result.errors)
      })
      assertCurrent()
      try {
        await publishMove(operation, documents, events, {
          ...change,
          directory,
          movedCompanions,
          open,
          drafts
        })
      } catch (error) {
        errors.push(error)
      }
      if (errors.length) throw errors[0]
      assertCurrent()
    }
    try {
      await controller.withMoveReservation(path, to, move, companions.flat())
      return { published: true } as const
    } catch (error) {
      if (!onDisk || !operation.isCurrent()) throw error
      return { published: false, error } as const
    }
  }

  return { commit }
}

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
      } else await steps.ensureParents(target)
      const rename = async (source: string, destination: string) => {
        await fs.rename(source, destination)
        steps.done(() => operation.project.fs.rename(destination, source))
      }
      // A host that refuses to overwrite an existing name can see the file itself at target.
      if (
        from !== target &&
        from.toLowerCase() === target.toLowerCase() &&
        (await fs.exists(target))
      ) {
        const temporary = from.slice(0, from.lastIndexOf('/') + 1) + '.salp-' + crypto.randomUUID()
        await rename(from, temporary)
        await rename(temporary, target)
      } else await rename(from, target)
    }
  })
  return movedCompanions
}

async function publishMove(
  operation: ProjectOperation,
  documents: WorkspaceDocuments,
  { publish, index }: ReturnType<typeof fileEvents>,
  move: CommittedMove
) {
  const { path, to, open, directory } = move
  const studioChanges = move.movedCompanions.flatMap(([from, target]): WorkspaceMutation[] => [
    { kind: 'unlink', path: from },
    { kind: 'rescan', path: target }
  ])
  for (const [from, target] of move.drafts)
    studioChanges.push({ kind: 'moveBytes', path: from, to: target, sources: operation.sources })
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
  // The disk move has committed. Even a failed edit must retire its old path.
  const flushed = await operation.run(() =>
    Promise.allSettled(open.map(async ({ document }) => document.flushEdits()))
  )
  const scans: WorkspaceMutation[] = directory
    ? [
        { kind: 'rescan', path },
        { kind: 'rescan', path: to }
      ]
    : []
  try {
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
  } finally {
    // These files are already on disk. A rejected session update only
    // retries the live drafts and cannot rediscover closed files for the index.
    if (directory && operation.isCurrent()) {
      await index([{ path, source: null }])
      await publishFolder(operation, documents, index, to, new Set(open.map(file => file.to)))
    }
  }
  for (const result of flushed) if (result.status === 'rejected') throw result.reason
}

/** Index readable files first so a locked folder cannot hide its siblings. */
async function publishFolder(
  operation: ProjectOperation,
  documents: WorkspaceDocuments,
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
  documents: WorkspaceDocuments,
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
