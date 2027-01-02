import type { EditorCatalog } from '~/workbench/editor/editorCatalog'
import { TabHost } from '~/workbench/editor/tabHost'
import { createVoxelClipboardStore } from '~/workbench/editor/voxelClipboardModel'
import { createExplorerClipboardStore } from '~/workbench/explorer/explorerClipboard'
import { createEditorWorkspace } from '~/workbench/editor/useWorkspace'
import { clearBedrockFileTypeCache } from './bedrockFileTypes'
import type { OpenedFileStore } from './openedFiles'

export type WorkspaceDocuments = Omit<
  ReturnType<typeof createWorkspaceDocuments>,
  'activeProject' | 'startProject' | 'disposeActivation'
>

/** The documents and tabs of a window. They start without a project. */
export function createWorkspaceDocuments(
  editors: EditorCatalog,
  openedFiles?: Pick<OpenedFileStore, 'clear'>
) {
  const explorerClipboard = createExplorerClipboardStore()
  const voxelClipboard = createVoxelClipboardStore()
  const { documents, activeProject } = createEditorWorkspace(new TabHost(editors), opening => {
    clearBedrockFileTypeCache()
    if (opening) openedFiles?.clear()
  })
  activeProject.onEnd(() => {
    if (!documents.controller.signal.aborted) return
    explorerClipboard.clear()
    voxelClipboard.clear()
  })
  documents.subscribeMoves(explorerClipboard.move)
  return Object.assign(documents, {
    explorerClipboard,
    voxelClipboard,
    activeProject,
    dispose: activeProject.disposeActivation
  })
}
