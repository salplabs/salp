import { getOwner, runWithOwner, until } from '@solidjs/signals'
import type {
  ModelAnimationBindingOptions,
  ModelAnimationPreviewViewer
} from '../../modelAnimationBindingTypes'

/** The viewer that plays the clips. There is none until the preview has loaded. */
export function createTimelineViewer(
  getPreviewPanel: ModelAnimationBindingOptions['getPreviewPanel']
) {
  const owner = getOwner()
  const current = (): ModelAnimationPreviewViewer | null => getPreviewPanel()?.getViewer?.() ?? null

  /** Waits until the viewer can load clips. After the timeout, returns what there is. */
  async function whenReady(timeout = 8000, signal?: AbortSignal) {
    try {
      return await runWithOwner(owner, () =>
        until(
          () => {
            const viewer = current()
            return viewer?.loadAnimations && (getPreviewPanel()?.isReady?.() ?? true)
              ? viewer
              : null
          },
          { timeout, signal }
        )
      )
    } catch (cause) {
      if (signal?.aborted) throw cause
      return current()
    }
  }

  return { current, whenReady }
}
export type TimelineViewer = ReturnType<typeof createTimelineViewer>
