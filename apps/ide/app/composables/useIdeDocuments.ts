import { useIdeWorkspace } from '~/workbench/editor/useIdeWorkspace'
import { createIdeActivation } from '~/workbench/editor/ideActivation'

export type IdeDocuments = ReturnType<typeof useIdeWorkspace> & {
  /** Activation root that owns TabHost + editor resource registry. */
  activation: ReturnType<typeof createIdeActivation>
  explorerClipboard: ReturnType<typeof createIdeActivation>['explorerClipboard']
  voxelClipboard: ReturnType<typeof createIdeActivation>['voxelClipboard']
  /** Ends the open project, closes its documents and tabs, and clears the clipboards. */
  dispose(): Promise<void>
}

/** The documents and tabs of a window. They start without a project. */
export function createIdeDocuments(): IdeDocuments {
  const activation = createIdeActivation()
  const documents = useIdeWorkspace([], { tabHost: activation.tabHost })
  return Object.assign(documents, {
    activation,
    explorerClipboard: activation.explorerClipboard,
    voxelClipboard: activation.voxelClipboard,
    async dispose() {
      await documents.disposeActivation()
      await activation.dispose()
    }
  })
}
