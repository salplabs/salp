/** Creates and replaces whole files. Load it on demand to keep it out of the startup code. */
import { projectChanges } from './projectChanges'
import { executeFilePlan, type FilePlanWrite } from '@salplabs/ide-core/file-plan'
import { FileChangedError, hasUnsavedResourceChangesNow } from '@salplabs/ide-core/workspace'
import type { AssetKind } from '@salplabs/asset-source'
import { joinProjectPath } from '@salplabs/ide-runtime/browser'
import { createWorld } from '@salplabs/ide-runtime/browser/world-creation'
import type { BuildChange } from '@salplabs/ide-runtime/protocol'
import type { WorkspaceDocuments } from './useWorkspaceDocuments'
import { captureFileInputs } from './fileInputs'
import { changesFileList, writeProjectAsset } from './projectAssetWriter'
import { fileEvents, readForEdit, type ProjectFilePublisher } from './projectFiles'
import type { ProjectOperation } from '~/project/projectOperation'

const kindFor = (path: string): AssetKind =>
  /(?:^|\/)models\/|\.geo\.json$/i.test(path)
    ? 'geometry'
    : /\.(png|tga|jpe?g|webp)$/i.test(path)
      ? 'texture'
      : 'unknown'

/** Creates a world and publishes its files. Other writes to these paths wait until it is done. */
export async function writeWorld(
  operation: ProjectOperation,
  publisher: ProjectFilePublisher,
  input: Parameters<typeof createWorld>[1]
) {
  const events = fileEvents(
    operation,
    publisher.captureFileChangeNotifications,
    publisher.scheduleWatchBuild
  )
  const root = joinProjectPath(input.directory, input.name.trim())
  const name = joinProjectPath(root, 'levelname.txt')
  const metadata = joinProjectPath(root, 'level.dat')
  return operation.controller.writeMany([root, name, metadata], async () => {
    const path = await createWorld(operation.fs, input)
    await events.publish([
      { kind: 'mkdir', path },
      { kind: 'mkdir', path: joinProjectPath(path, 'db') },
      { kind: 'add', path: name, content: input.name.trim() },
      { kind: 'add', path: metadata, content: null }
    ])
    operation.assertCurrent()
    publisher.fileListChanged()
    void publisher.refreshGitStatus?.()
    return path
  })
}

/**
 * Creates or replaces a file for a studio. Throws if an editor has unsaved changes to it.
 */
export async function writeStudioFile(
  operation: ProjectOperation,
  documents: Documents,
  publisher: ProjectFilePublisher,
  path: string,
  content: string | Uint8Array
) {
  const resource = documents.getResource(path)
  const before = resource?.snapshot()
  const check = () => {
    if (
      resource !== documents.getResource(path) ||
      documents.resources.forPath(path).some(hasUnsavedResourceChangesNow)
    )
      throw new FileChangedError(path)
    if (!resource || !before) return
    const now = resource.snapshot()
    // Opening an editor changes the revision from 0 to 1 without changing the text.
    const initialized = !before.revision && now.revision === 1 && before.source === now.source
    if (
      now.sourceConflict ||
      !resource.canStageSource(now.revision) ||
      (now.revision !== before.revision && !initialized)
    )
      throw new FileChangedError(path)
  }
  let follow: (() => Promise<unknown>) | undefined
  const owned = typeof content === 'string' ? content : content.slice()
  await operation.controller.write(path, async () => {
    operation.assertCurrent()
    await writeProjectAsset({
      ...publisher,
      path,
      content: owned,
      kind: typeof content === 'string' ? undefined : 'texture',
      sources: operation.sources,
      fs: operation.fs,
      session: operation.project.session,
      notifyWorkspaceFileChange: publisher.captureFileChangeNotifications(operation),
      isCurrent: operation.isCurrent,
      beforeWrite: check,
      written(saved) {
        const open = typeof saved === 'string' ? documents.getResource(path) : undefined
        if (!open || typeof saved !== 'string') return
        const { source, revision, dirty } = open.snapshot()
        // Apply it as an edit, so that it can be undone. If the editor has newer changes, it shows a
        // conflict.
        if (!dirty && (source === saved || open.stageSource(saved, revision))) open.markClean()
        else follow = () => open.applyExternal(saved, operation.isCurrent)
      }
    })
  })
  await follow?.()
}

type Draft = {
  path: string
  source: string
  isCurrent(): boolean
  stage(): void
}

/**
 * Prepares a change to a related file, such as an atlas. `stage` opens it as an unsaved edit for
 * review.
 */
export async function prepareDraft(
  operation: ProjectOperation,
  documents: WorkspaceDocuments,
  path: string,
  edit: (source: string | null) => Promise<string>
): Promise<Draft> {
  const target = await readForEdit(operation, documents, path, true)
  const source = await edit(target.source)
  return {
    path,
    source,
    isCurrent: () =>
      target.isCurrent() && (!target.resource || target.resource.canStageSource(target.revision!)),
    stage() {
      if (target.resource && !target.resource.stageSource(source, target.revision!))
        throw new FileChangedError(path)
      documents.open({
        path,
        content: source,
        baseline: target.source,
        dirty: true,
        preview: false
      })
    }
  }
}

const NO_DRAFTS: readonly Draft[] = []
type Write = FilePlanWrite & { merge?: boolean }
type Progress = {
  drafts?: readonly Draft[]
  onPublishProgress?(completed: number, total: number): void
  onProgress?(completed: number, total: number): void
  isCurrent?: () => boolean
}
type Documents = Pick<WorkspaceDocuments, 'getResource' | 'resources'>

/** The project in which a dialog creates files, and how it publishes them. */
export type CreationTarget = {
  operation: ProjectOperation
  documents: WorkspaceDocuments
  publisher: ProjectFilePublisher
}

/**
 * Writes several files as one change. The read functions record the files they read, and `apply`
 * reports a conflict if one of them has changed since.
 */
export function createFilePlan(
  operation: ProjectOperation,
  documents: Documents,
  publisher: ProjectFilePublisher
) {
  const capture = captureFileInputs(operation, documents)
  return {
    capture: capture.capture,
    validate: capture.validate,
    conflicts: capture.conflicts,
    readText: capture.readText,
    readBytes: capture.readBytes,
    apply,
    async create(
      paths: readonly string[],
      prepare: () => readonly Write[] | Promise<readonly Write[]>,
      exists: (paths: string[]) => string,
      drafts?: readonly Draft[]
    ) {
      const existing = await capture.conflicts(paths)
      if (existing.length) throw new Error(exists(existing))
      await apply(await prepare(), { drafts })
    }
  }

  async function apply(writes: readonly Write[], options: Progress = {}) {
    // A merge already contains the unsaved text of the editor. A replacement would discard it.
    for (const write of writes) {
      if (
        !write.merge &&
        documents.resources.forPath(write.path).some(hasUnsavedResourceChangesNow)
      )
        throw new Error(`Save or revert ${write.path} first.`)
    }
    const drafts = options.drafts ?? NO_DRAFTS
    const assertLive = () => {
      capture.assertLive()
      for (const draft of drafts) if (!draft.isCurrent()) throw new FileChangedError(draft.path)
    }
    const assertCurrent = () => {
      operation.assertCurrent()
      if (options.isCurrent?.() === false)
        throw new Error('The project changed or the turn was stopped.')
    }
    async function run<T>(work: () => T | Promise<T>): Promise<T> {
      assertCurrent()
      const result = await work()
      assertCurrent()
      return result
    }
    assertCurrent()
    const notify = publisher.captureFileChangeNotifications(operation)
    const { session, fs: disk } = operation.project
    const owner = projectChanges(session)
    const directories: string[] = []
    // Files are written concurrently. Files in the same directory share one promise, so that it is
    // created once.
    const knownDirectories = new Map<string, Promise<void>>()
    async function ensureDirectory(path: string, parent: Promise<void> | undefined) {
      await parent
      if (await run(() => operation.fs.exists(path))) return
      assertCurrent()
      await operation.fs.createDirectory(path)
      directories.push(path)
      assertCurrent()
    }
    const read = async (path: string) => ((await disk.exists(path)) ? disk.readBytes(path) : null)
    await executeFilePlan({
      writes,
      paths: capture.paths(),
      reserve: (paths, work) =>
        operation.controller.writeMany(
          drafts.length ? [...paths, ...drafts.map(draft => draft.path)] : paths,
          () => owner.runPlan(work)
        ),
      validate: capture.validate,
      assertCurrent,
      assertLive,
      read,
      async write(path, bytes) {
        const parts = path.split('/')
        parts.pop()
        let parent = ''
        let ready: Promise<void> | undefined
        for (const part of parts) {
          parent = parent ? `${parent}/${part}` : part
          let known = knownDirectories.get(parent)
          if (!known) knownDirectories.set(parent, (known = ensureDirectory(parent, ready)))
          ready = known
        }
        await ready
        await run(() => operation.fs.writeBytes(path, bytes))
      },
      restore: async (path, before) => {
        if (before === null) await disk.remove(path)
        else await disk.writeBytes(path, before)
      },
      async cleanup() {
        // Restoring saved bytes must not acknowledge the draft we tried to merge.
        for (const { path } of writes) owner.protectDraft(path)
        const failures = []
        for (const path of [...directories].reverse()) {
          try {
            if ((await disk.exists(path)) && (await disk.list(path)).length === 0)
              await disk.remove(path)
          } catch (error) {
            failures.push({ path, message: String(error) })
          }
        }
        return failures
      },
      onProgress: options.onProgress,
      async publish(changes) {
        await owner.publishPlan(
          drafts.length ? [...changes, ...drafts] : changes,
          () => {
            assertCurrent()
            assertLive()
            const updates: BuildChange[] = changes.map(({ path }) => ({ path, kind: 'upsert' }))
            for (const { path, source } of drafts) updates.push({ path, kind: 'overlay', source })
            return updates
          },
          async () => {
            assertCurrent()
            options.onPublishProgress?.(0, changes.length)
            let published = 0
            if (notify.batch) {
              while (published < changes.length) {
                const chunk: { path: string; source: string }[] = []
                let bytes = 0
                while (published + chunk.length < changes.length && chunk.length < 64) {
                  const change = changes[published + chunk.length]!
                  if (chunk.length && bytes + change.bytes.byteLength > 16 * 1024 * 1024) break
                  chunk.push({ path: change.path, source: change.text ?? '' })
                  bytes += change.bytes.byteLength
                }
                await run(() => notify.batch!(chunk, { emitAssetChange: false }))
                published += chunk.length
                options.onPublishProgress?.(published, changes.length)
              }
            } else
              for (const change of changes) {
                await run(() => notify(change.path, change.text ?? '', { emitAssetChange: false }))
                options.onPublishProgress?.(++published, changes.length)
              }
            for (const { path, source } of drafts) await run(() => notify(path, source))
          }
        )
        assertCurrent()
        assertLive()
        const documentsToStage = changes.flatMap(change => {
          const resource = documents.getResource(change.path)
          if (!resource || change.text === undefined) return []
          const { source, revision } = resource.snapshot()
          if (source === change.text) return []
          if (!resource.canStageSource(revision))
            throw new Error(`${change.path} has pending editor work.`)
          return [{ resource, revision, text: change.text }]
        })
        // No `await` in this loop. An edit in between would make the checked revisions stale.
        for (const { resource, revision, text } of documentsToStage) {
          assertCurrent()
          if (!resource.stageSource(text, revision))
            throw new Error('Authored source staging invariant failed.')
          resource.markClean()
        }
        for (const draft of drafts) draft.stage()
        for (const change of changes) {
          assertCurrent()
          operation.sources.setDocument(change.path, change.bytes, false)
        }
        for (const change of changes) {
          assertCurrent()
          publisher.emitAssetChange({
            path: change.path,
            kind: kindFor(change.path),
            content: change.bytes
          })
        }
        assertCurrent()
        if (changes.some(({ path, before }) => changesFileList(path, before === null)))
          publisher.fileListChanged()
        assertCurrent()
        publisher.scheduleWatchBuild()
        assertCurrent()
        void publisher.refreshGitStatus?.()
      },
      async recoverPublication(changes) {
        // A cancelled command can leave accepted drafts behind in a live project.
        if (!operation.isCurrent()) return
        for (const change of changes) operation.sources.invalidate(change.path)
        // A rescan preserves drafts, including any the editor failed to stage.
        // Reconcile just the paths of this plan with what their owners now hold.
        await owner.publishPlan(
          drafts.length ? [...changes, ...drafts] : changes,
          () => {
            operation.assertCurrent()
            const updates: BuildChange[] = []
            function restore(path: string, written: boolean) {
              if (written) updates.push({ path, kind: 'upsert' })
              const text = documents.getResource(path)?.snapshot()
              const bytes = !text?.dirty && operation.sources.captureDraft(path)
              if (text?.dirty) updates.push({ path, kind: 'overlay', source: text.source })
              else if (bytes) updates.push(bytes)
              else if (!written) updates.push({ path, kind: 'overlay-remove' })
            }
            for (const { path } of changes) restore(path, true)
            for (const { path } of drafts) restore(path, false)
            return updates
          },
          async () => {
            /** The current text in the editor or on disk. Null if the file doesn't exist. */
            const sourceOf = async (path: string) => {
              const open = documents.getResource(path)?.snapshot()
              if (open) return open.source
              if (!(await operation.run(() => operation.fs.exists(path)))) return null
              return new TextDecoder().decode(
                await operation.run(() => operation.fs.readBytes(path))
              )
            }
            for (const { path, text } of changes) {
              const source = text === undefined ? '' : await sourceOf(path)
              await operation.run(() => notify(path, source, { emitAssetChange: false }))
            }
            // The language server may already have received the drafts, even if they were never opened.
            // Send it the current text.
            for (const { path } of drafts) {
              const source = await sourceOf(path)
              await operation.run(() => notify(path, source))
            }
          }
        )
        operation.assertCurrent()
        if (changes.some(({ path, before }) => changesFileList(path, before === null)))
          publisher.fileListChanged()
        publisher.scheduleWatchBuild()
      }
    })
  }
}
