import { createMemo, untrack } from '@solidjs/signals'
import type { PreviewResource } from './editorResources'

/**
 * Gives a pane access to the preview resource of the tab that the host shows.
 *
 * The host switches to the next tab before this pane is disposed. If that tab has no preview
 * resource, the pane keeps using the last one.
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
