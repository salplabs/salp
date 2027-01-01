import { sameDocumentPath } from '~/workbench/editor/documentIdentity'
import {
  geometrySourceSnapshotForCapture,
  type ModelResourceState
} from '../../modelEditorResource'
import type { EditedGeometry } from './editedGeometry'
import type { Publications } from './publications'
import type { ModelEditSessionOptions } from './types'

type CaptureInputs = Pick<
  ModelEditSessionOptions,
  | 'modelResource'
  | 'document'
  | 'setLockedElements'
  | 'captureSelection'
  | 'activeGeometryPath'
  | 'animationDocument'
  | 'activeAnimationPath'
>

type Changes = Partial<
  Omit<ModelResourceState, 'locks' | 'geometry' | 'geometrySourceSnapshot'>
> & {
  geometrySourceSnapshot?: string
}

/** A gesture captures the finished draft and the newest animation edit, even while
 * the resource still writes an earlier edit. Text stays lazy until a write needs it. */
export function useModelResourceCapture(
  options: CaptureInputs,
  draft: EditedGeometry['draft'],
  acceptedState: Publications['acceptedState']
) {
  return function capture(changes?: Changes): ModelResourceState | null {
    const geometry = draft()?.base ?? options.document()
    if (!geometry) return null
    const accepted = acceptedState()
    const current = options.modelResource()?.snapshot().value
    const {
      geometryPath = options.activeGeometryPath(),
      geometrySourceSnapshot,
      animation = accepted ? accepted.animation : options.animationDocument(),
      animationPath = options.activeAnimationPath(),
      animationSourceSnapshot,
      animationDirty = accepted?.animationDirty ?? current?.animationDirty ?? false,
      selection = options.captureSelection()
    } = changes ?? {}
    return {
      geometry,
      geometryPath,
      get geometrySourceSnapshot() {
        return geometrySourceSnapshotForCapture(geometry, current, geometrySourceSnapshot)
      },
      animation,
      animationPath,
      get animationSourceSnapshot() {
        return (
          animationSourceSnapshot ??
          (sameDocumentPath(current?.animationPath, animationPath)
            ? (current?.animationSourceSnapshot ?? null)
            : null)
        )
      },
      animationDirty,
      // Include a lock toggled before Solid flushes.
      locks: options.setLockedElements(current => current),
      selection
    }
  }
}

export type CaptureResourceState = ReturnType<typeof useModelResourceCapture>
