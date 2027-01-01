import { createSignal, createMemo } from '@solidjs/signals'
import type { useProjectWorkspace } from '../useProjectWorkspace'
import type { Layout } from '~/session/layout'
import type { FileWorkspace } from '~/files/fileWorkspace'
import { useProjectPackIcons } from './useProjectPackIcons'
import type { CreateProjectResult, LibraryCreateRequest } from './libraryTypes'

type Workspace = ReturnType<typeof useProjectWorkspace>

export function createLibrary(
  workspace: Workspace,
  { panels, panelLayout }: Pick<Layout, 'panels' | 'panelLayout'>,
  {
    projectFiles,
    projectDocuments,
    status
  }: Pick<FileWorkspace, 'projectFiles' | 'projectDocuments' | 'status'>
) {
  const { recovery, activation } = projectDocuments
  const visible = createMemo(
    () => !activation.pending() && (!status.hasEditor() || panels.activePanel() === 'library')
  )
  const [createRequest, setCreateRequest] = createSignal(0)
  const icons = useProjectPackIcons({
    projects: workspace.catalogProjects,
    catalogBusy: workspace.catalogBusy,
    current: workspace.project,
    assetChanges: projectFiles.assetChanges,
    fileSystem: workspace.catalogProjectFileSystem
  })
  function openProjectCreation() {
    panelLayout.showLibrary()
    setCreateRequest(previous => previous + 1)
  }
  /**
   * Resolves once the project was opened, failed or was cancelled. New project stays open until
   * then.
   */
  async function create(payload: LibraryCreateRequest): Promise<CreateProjectResult> {
    return payload.destination === 'native'
      ? workspace.createNativeProject(payload)
      : payload.destination === 'library' && payload.libraryId
        ? workspace.createInLibrary(payload.libraryId, payload)
        : workspace.createBrowserProject(payload)
  }
  function openRecent(id: string) {
    if (workspace.projectNow()?.id === id) {
      panelLayout.showCurrentProject()
      return
    }
    void workspace.openProject(id)
  }
  return {
    workspace,
    recovery,
    visible,
    icons,
    createRequest,
    openProjectCreation,
    consumeCreateRequest(request: number) {
      if (request === createRequest()) setCreateRequest(0)
    },
    create,
    openRecent,
    remove: workspace.removeFromCatalog
  }
}
