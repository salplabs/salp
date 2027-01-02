import { createSignal, createMemo } from '@solidjs/signals'
import type { ProjectWorkspace } from '../useProjectWorkspace'
import type { AssetChangeBus } from '@salplabs/asset-source'
import type { useWorkspaceRecovery } from '~/workbench/recovery/useWorkspaceRecovery'
import { useProjectPackIcons } from './useProjectPackIcons'
import type { CreateProjectResult, LibraryCreateRequest } from './libraryTypes'

export function createLibrary(options: {
  workspace: ProjectWorkspace
  recovery: ReturnType<typeof useWorkspaceRecovery>
  assetChanges: AssetChangeBus
  visible(): boolean
  showLibrary(): void
  showCurrentProject(): void
}) {
  const { workspace, recovery, assetChanges } = options
  const visible = createMemo(options.visible)
  const [createRequest, setCreateRequest] = createSignal(0)
  const icons = useProjectPackIcons({
    projects: workspace.catalogProjects,
    catalogBusy: workspace.catalogBusy,
    current: workspace.project,
    assetChanges,
    fileSystem: workspace.catalogProjectFileSystem
  })
  function openProjectCreation() {
    options.showLibrary()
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
      options.showCurrentProject()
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
