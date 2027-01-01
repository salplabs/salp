import { onCleanup } from '@solidjs/signals'
import type { AssetChange } from '@salplabs/asset-source'
import {
  hostErrorFromUnknown,
  type BuildChange,
  type DraftSource
} from '@salplabs/ide-runtime/protocol'
import { createLatestValueQueue, type LatestValueQueue } from '@salplabs/task-queue'
import { assetKindOf } from './projectAssetWriter'
import {
  turnsOf,
  type CaptureFileChangeNotifications,
  type FileChangeNotifications,
  type ProjectLifetime,
  type ProjectOperation
} from '~/project/projectOperation'
import { describeError } from './reportSave'
import { normalizeDocumentPath } from '~/workbench/editor/documentIdentity'
import { useToast } from '~/shell/notifications/useToast'

/** What an editor shows of a file. It is the same as on disk again if it isn't `dirty`. */
export type Overlay = { path: string; dirty: boolean } & (
  | { source: DraftSource }
  | { bytes: Uint8Array; ownership?: 'shared' }
)
type Edit = Overlay & { operation: ProjectOperation; notify: FileChangeNotifications }

export type ProjectOverlaysOptions = {
  lifetime: ProjectLifetime
  captureFileChangeNotifications: CaptureFileChangeNotifications
  emitAssetChange: (change: Omit<AssetChange, 'revision'>) => void
}

/** A session that has ended or was replaced fails what it still had to do. */
function isSessionOver(error: unknown): boolean {
  const { code } = hostErrorFromUnknown(error)
  return code === 'closed' || code === 'cancelled'
}

function buildChangeOf(edit: Overlay): BuildChange {
  const { path } = edit
  if (!edit.dirty) return { path, kind: 'upsert' }
  return 'bytes' in edit
    ? { path, kind: 'binary-overlay', bytes: Array.from(edit.bytes) }
    : { path, kind: 'overlay', source: edit.source }
}

/** Runs one `send` per file at a time. Of the edits that come meanwhile, only the last one counts. */
function createFileQueues(
  send: (edit: Edit) => Promise<void>,
  failed: (edit: Edit, error: unknown) => void
) {
  const queues = new Map<string, LatestValueQueue<Edit>>()
  return {
    push(edit: Edit): Promise<void> {
      const { path } = edit
      const queue = queues.get(path) ?? createLatestValueQueue(send)
      // All edits of a run get the same promise, so the first one cleans up and reports.
      const startsRun = queue.idle
      queues.set(path, queue)
      const sent = queue.push(edit)
      if (startsRun) {
        const isCurrent = () => queues.get(path) === queue
        void sent
          .catch(error => {
            if (isCurrent()) failed(edit, error)
          })
          .then(() => {
            if (isCurrent() && queue.idle) queues.delete(path)
          })
      }
      return sent
    },
    async flush(): Promise<void> {
      await Promise.all([...queues.values()].map(queue => queue.flush()))
    },
    clear(): void {
      for (const queue of queues.values()) queue.dispose()
      queues.clear()
    }
  }
}

/**
 * Tells the project session and then the language server and the previews what the editors show, so
 * that builds and diagnostics include unsaved edits.
 */
export function useProjectOverlays(options: ProjectOverlaysOptions) {
  const { lifetime } = options
  const toast = useToast()
  let isDisposed = false

  // It can take seconds for a large file, and the editor doesn't wait for it.
  const languageQueue = createFileQueues(async edit => {
    if ('source' in edit) await edit.notify(edit.path, edit.source, { overlay: true })
  }, report)

  const sessionQueue = createFileQueues(async edit => {
    const { operation } = edit
    const { session } = operation.project
    await turnsOf(session).enqueue(async () => {
      if (operation.isCurrent()) await session.applyChanges([buildChangeOf(edit)])
    })
    if (!operation.isCurrent()) return
    if ('bytes' in edit) showBytes(edit)
    else void languageQueue.push(edit)
  }, report)

  function showBytes({ path, bytes }: Overlay & { bytes: Uint8Array }): void {
    options.emitAssetChange({
      path,
      kind: assetKindOf(path),
      content: bytes.slice(),
      isOverlay: true
    })
  }

  function report(edit: Edit, error: unknown): void {
    if (!edit.operation.isCurrent() || isSessionOver(error)) return
    const isStructure = assetKindOf(edit.path) !== 'texture'
    toast.add({
      title:
        'source' in edit
          ? 'Could not apply editor overlay'
          : isStructure
            ? 'Could not update structure preview'
            : 'Could not update texture',
      description: describeError(error),
      color: 'error'
    })
  }

  const capture = () => lifetime.capture(() => !isDisposed)

  /** Ends when the project session has the edit, or a newer one of the same file. */
  function publish(overlay: Overlay): Promise<void> | undefined {
    const operation = capture()
    if (!operation?.isCurrent()) return
    const edit: Edit = {
      ...overlay,
      path: normalizeDocumentPath(overlay.path),
      operation,
      notify: options.captureFileChangeNotifications(operation)
    }
    if ('bytes' in edit) {
      if (!edit.ownership) edit.bytes = edit.bytes.slice()
      operation.sources.setRevision(edit.path, edit.bytes, edit.dirty)
    }
    return sessionQueue.push(edit)
  }

  /** Waits until everybody has all edits. */
  async function flush(): Promise<void> {
    const operation = capture()
    if (!operation?.isCurrent()) return
    await sessionQueue.flush()
    await languageQueue.flush()
    operation.assertCurrent()
    await turnsOf(operation.project.session).pending
  }

  function clear(): void {
    sessionQueue.clear()
    languageQueue.clear()
  }
  onCleanup(lifetime.onEnd(clear))
  onCleanup(() => {
    isDisposed = true
    clear()
  })

  return { publish, flush }
}

export type ProjectOverlays = ReturnType<typeof useProjectOverlays>
