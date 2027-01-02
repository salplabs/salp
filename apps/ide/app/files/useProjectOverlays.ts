import { projectChanges } from './projectChanges'
import { onCleanup } from '@solidjs/signals'
import type { AssetChange } from '@salplabs/asset-source'
import { hostErrorFromUnknown, type DraftSource } from '@salplabs/ide-runtime/protocol'
import { assetKindOf } from './projectAssetWriter'
import {
  type CaptureFileChangeNotifications,
  type FileChangeNotifications,
  type ProjectLifetime,
  type ProjectOperation
} from '~/project/projectOperation'
import { describeError } from './reportSave'
import { normalizeDocumentPath } from '~/workbench/editor/documentIdentity'
import { useToast } from '~/shell/notifications/useToast'

/** What an editor shows of a file. It is the same as on disk again if it isn't `dirty`. */
type Overlay = { path: string; dirty: boolean } & (
  | { source: DraftSource }
  | { bytes: Uint8Array; ownership?: 'shared' }
)
export type Edit = Overlay & { operation: ProjectOperation; notify: FileChangeNotifications }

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

/**
 * Tells the project session and then the language server and the previews what the editors show, so
 * that builds and diagnostics include unsaved edits.
 */
export function useProjectOverlays(options: ProjectOverlaysOptions) {
  const { lifetime } = options
  const toast = useToast()
  let isDisposed = false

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
    return projectChanges(operation.project.session).publishDraft(edit, showBytes, report)
  }

  /** Waits until everybody has all edits. */
  async function flush(): Promise<void> {
    const operation = capture()
    if (!operation?.isCurrent()) return
    await projectChanges(operation.project.session).waitFor.index()
    operation.assertCurrent()
  }

  onCleanup(() => {
    isDisposed = true
  })

  return { publish, flush }
}

export type ProjectOverlays = ReturnType<typeof useProjectOverlays>
