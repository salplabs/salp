import { onCleanup } from '@solidjs/signals'

import type { OpenedProject } from '@salpland/ide-runtime/protocol'
import type { useIdeWorkspace } from './useIdeWorkspace'

type Workspace = ReturnType<typeof useIdeWorkspace>

/** Bind service ownership at canonical activation commands, before the next open. */
export function useWorkbenchEditorActivation(options: {
  documents(): Workspace
  synchronize(): void
  suspend(): void
  subscribeProjectChange?: (
    listener: (previous: OpenedProject | null, next: OpenedProject | null) => void
  ) => () => void
}) {
  let documents = options.documents()
  let suspended = false
  const activated: Parameters<Workspace['subscribeActivation']>[0] = event => {
    // A reserved authored owner waits for its project admission. A completed
    // close/reset with no reserved project can accept standalone services again.
    if (suspended && event.current.controller.authoredProject) return
    suspended = false
    synchronize()
  }
  let stopActivation = documents.subscribeActivation(activated)
  const stopProject = options.subscribeProjectChange?.((_previous, next) => {
    // Departure owns this transition; no derived presentation read admits work.
    if (next === null) {
      suspended = true
      options.suspend()
    } else {
      suspended = false
      synchronize()
    }
  })
  function synchronize() {
    if (suspended) return
    const next = options.documents()
    if (next !== documents) {
      stopActivation()
      documents = next
      stopActivation = documents.subscribeActivation(activated)
    }
    options.synchronize()
  }
  onCleanup(() => {
    stopActivation()
    stopProject?.()
  })
  return synchronize
}
