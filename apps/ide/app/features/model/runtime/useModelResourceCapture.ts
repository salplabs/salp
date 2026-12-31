import type { Accessor, Signal } from '@solidjs/signals'
import { createMemo as computed } from '@solidjs/signals'
import { type AnimationDocument, type GeometryDocument } from '@salplabs/editor-model'
import { sameDocumentPath } from '~/workbench/editor/documentIdentity'
import {
  geometrySourceSnapshotForCapture,
  type ModelResource,
  type ModelResourceState,
  type ModelSelectionSnapshot
} from '../modelEditorResource'

type ModelResourceCaptureOptions = {
  modelResource: Accessor<ModelResource | null | undefined>
  document: Signal<GeometryDocument | null>
  lockedElements: Signal<Record<string, boolean>>
  captureSelection: () => ModelSelectionSnapshot
  /** Resolved `.geo.json` path — written by the edit session during loads. */
  activeGeometryPath: Signal<string | null>
  animationDocument: Signal<AnimationDocument | null>
  activeAnimationPath: Signal<string | null>
}

/**
 * Single source of truth for turning the live editing state into an
 * authoritative `ModelResourceState`. Shared by the edit session (loads,
 * restores, publishes) and the animation binding (keyframe commits) so both
 * observe the same snapshot rules.
 */
export function useModelResourceCapture(options: ModelResourceCaptureOptions) {
  const animationDirty = computed(
    () => options.modelResource()?.value.value?.animationDirty ?? false
  )

  function captureResourceState(
    captureOptions: {
      geometrySourceSnapshot?: string
      animationSourceSnapshot?: string | null
      animationDirty?: boolean
      animationDocument?: AnimationDocument | null
      animationPath?: string | null
      geometryDocument?: GeometryDocument
      geometryPath?: string | null
    } = {}
  ): ModelResourceState | null {
    const documentValue1 = captureOptions.geometryDocument ?? options.document[0]()
    if (!documentValue1) return null
    const currentResourceState = options.modelResource()?.snapshot().value
    const activeAnimationPathValue3 =
      captureOptions.animationPath !== undefined
        ? captureOptions.animationPath
        : options.activeAnimationPath[0]()
    const animationDocumentValue2 =
      captureOptions.animationDocument !== undefined
        ? captureOptions.animationDocument
        : options.animationDocument[0]()
    return {
      geometry: documentValue1,
      get geometrySourceSnapshot() {
        return geometrySourceSnapshotForCapture(
          documentValue1,
          currentResourceState,
          captureOptions.geometrySourceSnapshot
        )
      },
      geometryPath:
        captureOptions.geometryPath !== undefined
          ? captureOptions.geometryPath
          : options.activeGeometryPath[0](),
      animation: animationDocumentValue2,
      get animationSourceSnapshot() {
        return (
          captureOptions.animationSourceSnapshot ??
          (sameDocumentPath(currentResourceState?.animationPath, activeAnimationPathValue3)
            ? (currentResourceState?.animationSourceSnapshot ?? null)
            : null)
        )
      },
      animationPath: activeAnimationPathValue3,
      animationDirty: captureOptions.animationDirty ?? animationDirty(),
      // A signal getter sees the previous flush. The identity updater returns
      // the pending locks, including a toggle made just before this capture.
      locks: options.lockedElements[1](current => current),
      selection: options.captureSelection()
    }
  }

  return {
    animationDirty,
    captureResourceState
  }
}
