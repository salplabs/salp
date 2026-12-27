import { executeAuthoredPlan, type AuthoredPlanWrite } from '@salpland/ide-core/workspace'
import type { AssetKind } from '@salpland/asset-source'
import type { IdeDocuments } from '~/composables/useIdeDocuments'
import type { ProjectOperation, CaptureFileChangeNotifications } from './projectOperation'
import type { createAuthoredPlanCapture } from './authoredPlanCapture'

const kindFor = (path: string): AssetKind =>
  /(?:^|\/)models\/|\.geo\.json$/i.test(path)
    ? 'geometry'
    : /\.(png|tga|jpe?g|webp)$/i.test(path)
      ? 'texture'
      : 'unknown'

/** What publishes an authored plan's writes to the workspace. */
export type AuthoredPlanPublisher = {
  captureFileChangeNotifications: CaptureFileChangeNotifications
  emitAssetChange(change: { path: string; kind: AssetKind; content?: Uint8Array }): void
  scheduleWatchBuild(): void
  markProjectIndexDirty(): void
  refreshGitStatus?: () => Promise<unknown>
}

/** `applyAuthoredFeaturePlan`'s publish options from one publisher; notifications are captured now. */
export function authoredPublishOptions(publisher: AuthoredPlanPublisher) {
  return {
    notify: publisher.captureFileChangeNotifications(),
    emitAssetChange: publisher.emitAssetChange,
    scheduleWatchBuild: publisher.scheduleWatchBuild,
    markProjectIndexDirty: publisher.markProjectIndexDirty,
    refreshGitStatus: publisher.refreshGitStatus
  }
}

/** The modal and Agent share physical effects; their UI/review policies remain at the boundary. */
export async function applyAuthoredFeaturePlan(options: {
  operation: ProjectOperation
  documents: Pick<IdeDocuments, 'getResource'>
  capture: ReturnType<typeof createAuthoredPlanCapture>
  writes: readonly AuthoredPlanWrite[]
  notify: ReturnType<CaptureFileChangeNotifications>
  emitAssetChange(change: { path: string; kind: AssetKind; content?: Uint8Array }): void
  scheduleWatchBuild(): void
  markProjectIndexDirty(): void
  refreshGitStatus?: () => Promise<unknown>
  onPublishProgress?(completed: number, total: number): void
  onProgress?(completed: number, total: number): void
  /** Additional request admission, such as an Agent turn being stopped. */
  isCurrent?: () => boolean
}) {
  const { operation, documents, capture } = options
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
  const disk = operation.project.fs
  const directories: string[] = []
  // Files are written concurrently; those sharing a directory wait for one creation.
  const knownDirectories = new Map<string, Promise<void>>()
  async function ensureDirectory(path: string, parent: Promise<void> | undefined) {
    await parent
    if (await run(() => operation.fs.exists(path))) return
    assertCurrent()
    await operation.fs.createDirectory(path)
    directories.push(path)
    assertCurrent()
  }
  const read = async (path: string) =>
    (await disk.exists(path)) ? new Uint8Array(await disk.readBytes(path)) : null
  await executeAuthoredPlan({
    writes: options.writes,
    paths: capture.paths(),
    reserve: (paths, work) => operation.controller.writeMany(paths, work),
    validate: paths => capture.validate(paths),
    assertCurrent,
    assertLive: capture.assertLive,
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
      assertCurrent()
      capture.assertLive()
      await run(() =>
        operation.project.session.applyChanges(
          changes.map(change => ({ path: change.path, kind: 'upsert' as const }))
        )
      )
      options.onPublishProgress?.(0, changes.length)
      let published = 0
      if (options.notify.batch) {
        while (published < changes.length) {
          const chunk: AuthoredPlanWrite[] = []
          let bytes = 0
          while (published + chunk.length < changes.length && chunk.length < 64) {
            const change = changes[published + chunk.length]!
            if (chunk.length && bytes + change.bytes.byteLength > 16 * 1024 * 1024) break
            chunk.push(change)
            bytes += change.bytes.byteLength
          }
          await run(() =>
            options.notify.batch!(
              chunk.map(change => ({ path: change.path, source: change.text ?? '' })),
              { emitAssetChange: false }
            )
          )
          published += chunk.length
          options.onPublishProgress?.(published, changes.length)
        }
      } else
        for (const change of changes) {
          await run(() =>
            options.notify(change.path, change.text ?? '', { emitAssetChange: false })
          )
          options.onPublishProgress?.(++published, changes.length)
        }
      capture.assertLive()
      const documentsToStage = changes.flatMap(change => {
        const resource = documents.getResource(change.path)
        if (!resource || change.text === undefined || resource.snapshot().source === change.text)
          return []
        if (!resource.canStageSource(resource.snapshot().revision, change.text))
          throw new Error(`${change.path} has pending editor work.`)
        return [{ resource, revision: resource.snapshot().revision, text: change.text }]
      })
      // No await between checking all members and acknowledging only these revisions.
      for (const { resource, revision, text } of documentsToStage) {
        assertCurrent()
        if (!resource.stageSource(text, revision))
          throw new Error('Authored source staging invariant failed.')
        resource.markClean()
      }
      for (const change of changes) {
        assertCurrent()
        operation.sources.setDocument(change.path, change.bytes, false)
      }
      for (const change of changes) {
        assertCurrent()
        options.emitAssetChange({
          path: change.path,
          kind: kindFor(change.path),
          content: change.bytes
        })
      }
      assertCurrent()
      options.markProjectIndexDirty()
      assertCurrent()
      options.scheduleWatchBuild()
      assertCurrent()
      void options.refreshGitStatus?.()
    },
    async recoverPublication(changes) {
      if (!operation.isCurrent() || options.isCurrent?.() === false) return
      for (const change of changes) operation.sources.invalidate(change.path)
      const textOverlays = changes.flatMap(change => {
        const resource = documents.getResource(change.path)
        return resource?.snapshot().dirty
          ? [{ path: change.path, kind: 'overlay' as const, source: resource.snapshot().source }]
          : []
      })
      await run(() =>
        operation.project.session.applyChanges([
          { path: '', kind: 'rescan' },
          ...operation.sources.capture(),
          ...textOverlays
        ])
      )
      for (const change of changes) {
        const bytes = (await run(() => operation.fs.exists(change.path)))
          ? await run(() => operation.fs.readBytes(change.path))
          : null
        const source =
          documents.getResource(change.path)?.snapshot().source ??
          (change.text === undefined ? '' : bytes === null ? null : new TextDecoder().decode(bytes))
        await run(() => options.notify(change.path, source, { emitAssetChange: false }))
      }
      assertCurrent()
      options.markProjectIndexDirty()
      options.scheduleWatchBuild()
    }
  })
}
