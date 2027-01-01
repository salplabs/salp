import { createEffect, onCleanup, onSettled, untrack } from '@solidjs/signals'
import type { ModelAnimationBinding } from '../animation/useModelAnimationBinding'
import type { ModelEditPanelProps } from '../controllerTypes'
import type { useModelEditSession } from '../session/useModelEditSession'
import type { OpenAnimation } from './openAnimation'
import type { PreviewGeometry } from './previewGeometry'
import type { ModelEditState } from './state'

/** Loads the model, and again when the tab shows another file or the project changes. */
export function bindModelLoading(
  props: ModelEditPanelProps,
  {
    state: { selection, document, texturePaths },
    openAnimation,
    animation,
    preview,
    session
  }: {
    state: ModelEditState
    openAnimation: OpenAnimation
    animation: ModelAnimationBinding
    preview: PreviewGeometry
    session: ReturnType<typeof useModelEditSession>
  }
) {
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => clearTimeout(retryTimer))

  onSettled(() => void untrack(session.initDocument))
  createEffect(
    () => props.path,
    (path, previous) =>
      untrack(() => {
        if (path === previous) return
        // Persist UI/document state under the path we are leaving.
        if (previous && document()) selection.writeModelViewState()
        animation.resetInitialTool()
        void session.initDocument()
      }),
    { defer: true }
  )
  createEffect(
    () => props.context?.revision?.(),
    () =>
      untrack(() => {
        if (document()) {
          if (!texturePaths().length) void session.resolveTexturesForActiveGeometry()
          if (!openAnimation.animationDocument()) void animation.preload()
          return
        }
        // Retry failed seed-to-geometry discovery after the Rust index changes,
        // without replacing a successfully loaded or dirty editing session.
        if (!session.error() && !session.missingAssets().length) return
        clearTimeout(retryTimer)
        retryTimer = setTimeout(() => void session.loadDocument(), 200)
      }),
    { defer: true }
  )
  createEffect(
    selection.selectedGeometryIndex,
    index =>
      untrack(() => {
        if (!selection.restoringSelection()) {
          selection.seedSelectionFromGeometry(index)
          preview.reset()
        }
        void session.resolveTexturesForActiveGeometry()
      }),
    { defer: true }
  )
}
