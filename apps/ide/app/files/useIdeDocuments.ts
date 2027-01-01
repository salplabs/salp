import { createVoxelClipboardStore, type VoxelClipboardStore } from '~/shared/voxelClipboardModel'
import {
  createExplorerClipboardStore,
  type ExplorerClipboardStore
} from '~/utils/explorerClipboard'
import { useIdeWorkspace } from '~/workbench/editor/useIdeWorkspace'

export type IdeDocuments = ReturnType<typeof useIdeWorkspace> & {
  explorerClipboard: ExplorerClipboardStore
  voxelClipboard: VoxelClipboardStore
  /** Ends the open project, closes its documents and tabs, and clears the clipboards. */
  dispose(): Promise<void>
}

/** The documents and tabs of a window. They start without a project. */
export function createIdeDocuments(): IdeDocuments {
  const documents = useIdeWorkspace()
  const explorerClipboard = createExplorerClipboardStore()
  const voxelClipboard = createVoxelClipboardStore()
  return Object.assign(documents, {
    explorerClipboard,
    voxelClipboard,
    async dispose() {
      explorerClipboard.clear()
      voxelClipboard.clear()
      await documents.disposeActivation()
    }
  })
}
