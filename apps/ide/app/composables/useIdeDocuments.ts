import { useIdeWorkspace } from '~/workbench/editor/useIdeWorkspace'
import { createIdeActivation } from '~/workbench/editor/ideActivation'
import type { WorkspaceProjectIdentity } from '@salpland/ide-core/workspace'

export type IdeDocuments = ReturnType<typeof useIdeWorkspace> & {
  /** Activation root that owns TabHost + editor resource registry. */
  activation: ReturnType<typeof createIdeActivation>
  explorerClipboard: ReturnType<typeof createIdeActivation>['explorerClipboard']
  voxelClipboard: ReturnType<typeof createIdeActivation>['voxelClipboard']
  /** Await flush, close the controller, and release tab/asset state for this activation. */
  dispose(nextProject?: WorkspaceProjectIdentity): Promise<void>
}

/**
 * Create one project-scoped document + editor-group store.
 * Callers own activation lifetime; dispose before replacing with another instance.
 */
export function createIdeDocuments(): IdeDocuments {
  const activation = createIdeActivation()
  const documents = useIdeWorkspace([], { tabHost: activation.tabHost })
  return Object.assign(documents, {
    activation,
    explorerClipboard: activation.explorerClipboard,
    voxelClipboard: activation.voxelClipboard,
    async dispose(nextProject?: WorkspaceProjectIdentity) {
      await documents.disposeActivation(nextProject)
      await activation.dispose()
    }
  })
}

/**
 * Shell entry: one activation per call. Prefer {@link createIdeDocuments} when
 * the page manages project switch / dispose explicitly.
 */
export function useIdeDocuments(): IdeDocuments {
  return createIdeDocuments()
}
