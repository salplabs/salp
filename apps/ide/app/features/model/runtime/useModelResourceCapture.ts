import type { Accessor, Signal } from '@solidjs/signals'
import { createMemo as computed } from '@solidjs/signals'
import {
  serializeAnimationDocument,
  type AnimationDocument,
  type GeometryDocument
} from '@salpland/editor-model'
import { sameDocumentPath } from '~/workbench/editor/documentIdentity'
import {
  createModelResourceState,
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
    const currentAnimationSource =
      captureOptions.animationDirty && animationDocumentValue2
        ? serializeAnimationDocument(animationDocumentValue2)
        : sameDocumentPath(currentResourceState?.animationPath, activeAnimationPathValue3)
          ? (currentResourceState?.animationSourceSnapshot ?? null)
          : animationDocumentValue2
            ? serializeAnimationDocument(animationDocumentValue2)
            : null
    // Keep the exact source that established the current clean model state.
    // Serializing here is only correct after a visual geometry mutation; using
    // it for metadata-only transitions (for example binding animations) turns
    // authored JSONC formatting into an apparent model edit.
    const geometrySourceSnapshot = geometrySourceSnapshotForCapture(
      documentValue1,
      currentResourceState,
      captureOptions.geometrySourceSnapshot
    )
    return createModelResourceState({
      geometry: documentValue1,
      geometrySourceSnapshot,
      geometryPath:
        captureOptions.geometryPath !== undefined
          ? captureOptions.geometryPath
          : options.activeGeometryPath[0](),
      animation: animationDocumentValue2,
      animationSourceSnapshot: captureOptions.animationSourceSnapshot ?? currentAnimationSource,
      animationPath: activeAnimationPathValue3,
      animationDirty: captureOptions.animationDirty ?? animationDirty(),
      // A signal getter sees the previous flush. The identity updater returns
      // the pending locks, including a toggle made just before this capture.
      locks: options.lockedElements[1](current => current),
      selection: options.captureSelection()
    })
  }

  return {
    animationDirty,
    captureResourceState
  }
}
