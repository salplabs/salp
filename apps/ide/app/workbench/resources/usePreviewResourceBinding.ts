import { createMemo, untrack } from '@solidjs/signals'
import type { PreviewResource } from './editorResources'

/**
 * Reactive adapter for preview resources passed through a reusable pane.
 * Renderers keep their local Three.js/WebGL projections, while generation,
 * replacement, and disposal always resolve against the current host resource.
 *
 * The host shows the next tab's session before this pane is gone. A tab without
 * a preview has no resource, so the pane finishes on the last one it had.
 */
export function usePreviewResourceBinding<T>(hostResource: () => PreviewResource<T> | undefined) {
  let last: PreviewResource<T> | undefined
  const getResource = () => {
    last = hostResource() ?? last
    if (!last) throw new Error('A preview pane needs a preview resource.')
    return last
  }
  const resource = createMemo(getResource)
  const current = createMemo(() => resource().current.value)
  return {
    resource,
    current,
    snapshot: () => untrack(getResource).snapshot().value,
    begin: () => untrack(getResource).begin(),
    generation: () => untrack(getResource).generation(),
    isCurrent: (generation: number) => untrack(getResource).isCurrent(generation),
    attach: (value: T, generation: number) => untrack(getResource).attach(value, generation),
    reset: () => untrack(getResource).reset()
  }
}
