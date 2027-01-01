import type { Accessor, Setter } from '@solidjs/signals'
import { createMemo } from '@solidjs/signals'
import { type AnimationDocument, type GeometryDocument } from '@salplabs/editor-model'
import { sameDocumentPath } from '~/workbench/editor/documentIdentity'
import {
  geometrySourceSnapshotForCapture,
  type ModelResource,
  type ModelResourceState,
  type ModelSelectionSnapshot
} from '../../modelEditorResource'

type ModelResourceCaptureOptions = {
  modelResource: Accessor<ModelResource | null | undefined>
  document: Accessor<GeometryDocument | null>
  setLockedElements: Setter<Record<string, boolean>>
  captureSelection: () => ModelSelectionSnapshot
  /** Resolved `.geo.json` path — written by the edit session during loads. */
  activeGeometryPath: Accessor<string | null>
  animationDocument: Accessor<AnimationDocument | null>
  activeAnimationPath: Accessor<string | null>
}

/**
 * Single source of truth for turning the live editing state into an
 * authoritative `ModelResourceState`. Shared by the edit session (loads,
 * restores, publishes) and the animation binding (keyframe commits) so both
 * observe the same snapshot rules.
 */
export function useModelResourceCapture(options: ModelResourceCaptureOptions) {
  const animationDirty = createMemo(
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
    const documentValue1 = captureOptions.geometryDocument ?? options.document()
    if (!documentValue1) return null
    const currentResourceState = options.modelResource()?.snapshot().value
    const activeAnimationPathValue3 =
      captureOptions.animationPath !== undefined
        ? captureOptions.animationPath
        : options.activeAnimationPath()
    const animationDocumentValue2 =
      captureOptions.animationDocument !== undefined
        ? captureOptions.animationDocument
        : options.animationDocument()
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
          : options.activeGeometryPath(),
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
      locks: options.setLockedElements(current => current),
      selection: options.captureSelection()
    }
  }

  return {
    animationDirty,
    captureResourceState
  }
}

/** Turns the state being edited into a state of the resource. */
export type CaptureResourceState = ReturnType<
  typeof useModelResourceCapture
>['captureResourceState']
