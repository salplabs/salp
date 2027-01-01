import { createEffect, createSignal, setContext, untrack } from '@solidjs/signals'
import { parseIdeProjectConfig, parseJsonc } from '@salplabs/ide-runtime/browser'
import { useFolderSetupPrompt } from '~/project/useFolderSetupPrompt'
import type { Closing } from '~/files/closing'
import { createIdeDocuments, type IdeDocuments } from '~/files/useIdeDocuments'
import type { useIdeGitStatus } from '~/project/useIdeGitStatus'
import type { useIdePanels } from '~/shell/useIdePanels'
import type { ProjectFiles } from '~/files/useProjectFiles'
import type { ProjectConfig } from '~/project/useProjectConfig'
import { useOpenedFileConflicts } from '~/files/useOpenedFileConflicts'
import { useProjectDocumentServices } from '~/files/useProjectDocumentServices'
import { useProjectPackIcons } from '~/project/useProjectPackIcons'
import { useProjectWorkspace } from '~/project/useProjectWorkspace'
import { VoxelClipboardKey } from '~/shared/voxelClipboardModel'
import type { CreateProjectResult, LibraryCreateRequest } from '~/utils/libraryTypes'
import type { NotificationSink } from '~/utils/notifications'
import { createOpenedFileStore } from '~/utils/openedFiles'
import { readStored, writeStored, type PersistentStorage } from '~/utils/persistentStorage'
import { createOpenProject } from '~/utils/openProject'
import { editProjectJson } from '~/utils/projectFiles'
import { createProjectLifetime, type ProjectLifetime } from '~/utils/projectOperation'
import { IdeDocumentsKey } from '~/workbench/editor/ideInjectionKeys'
import type { trackFiles } from './files'
import { isMobileViewport } from './layout'

export type Project = ReturnType<typeof createProject>
type Workspace = ReturnType<typeof useProjectWorkspace>
type Panels = ReturnType<typeof useIdePanels>

export function createProject(persistentStorage: PersistentStorage | null) {
  const documents = createIdeDocuments()
  const openedFiles = createOpenedFileStore()
  setContext(IdeDocumentsKey, documents)
  setContext(VoxelClipboardKey, documents.voxelClipboard)
  const initialProjectId = readStored(persistentStorage, 'salp-last-workspace-id')
  const folderSetup = useFolderSetupPrompt()
  const workspace = useProjectWorkspace({
    initialProjectId,
    openProject: createOpenProject(documents, openedFiles),
    confirmFolderSetup: folderSetup.ask
  })
  const lifetime = createProjectLifetime(workspace, documents)
  return {
    documents,
    openedFiles,
    fileConflicts: useOpenedFileConflicts(openedFiles, documents),
    initialProjectId,
    folderSetup,
    workspace,
    lifetime
  }
}

export function createLibrary(options: {
  workspace: Workspace
  panels: Panels
  openSidebarPane(id: 'explorer'): void
  withDirtyGuard: Closing['withDirtyGuard']
  assetChanges: Parameters<typeof useProjectPackIcons>[0]['assetChanges']
}) {
  const { workspace, panels, openSidebarPane, withDirtyGuard } = options
  const [createRequest, setCreateRequest] = createSignal(0)
  const icons = useProjectPackIcons({
    projects: workspace.catalogProjects,
    catalogBusy: workspace.catalogBusy,
    current: workspace.project,
    assetChanges: options.assetChanges,
    fileSystem: workspace.catalogProjectFileSystem
  })
  function openProjectCreation() {
    panels.hideSidebarForLibrary()
    panels.showPanel('library')
    setCreateRequest(previous => previous + 1)
  }
  /**
   * Resolves once the project was opened, failed or was cancelled. New project stays open until
   * then.
   */
  async function create(payload: LibraryCreateRequest): Promise<CreateProjectResult> {
    let result: CreateProjectResult = { kind: 'cancelled' }
    await withDirtyGuard(async () => {
      result = await (payload.destination === 'native'
        ? workspace.createNativeProject(payload)
        : payload.destination === 'library' && payload.libraryId
          ? workspace.createInLibrary(payload.libraryId, payload)
          : workspace.createBrowserProject(payload))
    })
    return result
  }
  function openRecent(id: string) {
    if (workspace.project()?.id === id) {
      openSidebarPane('explorer')
      if (!isMobileViewport()) panels.showPanel('editor')
      return
    }
    void withDirtyGuard(() => workspace.openProject(id))
  }
  return {
    workspace,
    icons,
    createRequest,
    openProjectCreation,
    consumeCreateRequest(request: number) {
      if (request === createRequest()) setCreateRequest(0)
    },
    create,
    openRecent,
    remove: (id: string, deleteFiles: boolean) =>
      withDirtyGuard(() => workspace.removeFromCatalog(id, deleteFiles))
  }
}

export function createConfigEditor(lifetime: ProjectLifetime, documents: IdeDocuments) {
  /** Applies `edit` to `config.json` and saves it the way an editor does. */
  async function editProjectConfig(edit: (source: string, config: unknown) => string) {
    const operation = lifetime.capture()
    if (!operation) throw new Error('No project is open.')
    await editProjectJson(operation, documents, 'config.json', edit)
  }
  async function previewProjectConfig(edit: (source: string, config: unknown) => string) {
    const operation = lifetime.capture()
    if (!operation) return []
    const source = await operation.readText('config.json')
    const next = edit(source, await operation.run(() => parseJsonc(source)))
    return (await operation.run(() => parseIdeProjectConfig(next))).profiles
  }
  return { editProjectConfig, previewProjectConfig }
}

export function restoreProject({
  project: { workspace, documents, lifetime },
  config: { refreshProjectContext },
  publisher,
  editor,
  toast,
  refreshExplorer
}: Pick<Parameters<typeof useProjectDocumentServices>[0], 'editor'> & {
  project: Project
  config: ProjectConfig
  publisher: ProjectFiles['publisher']
  toast: NotificationSink
  refreshExplorer(): void
}) {
  const projectDocuments = useProjectDocumentServices({
    workspace,
    lifetime,
    documents,
    editor,
    ...publisher,
    refreshProjectContext,
    toast,
    scheduleWatchBuild(path) {
      if (path === '.gitignore' || path?.endsWith('/.gitignore')) refreshExplorer()
      publisher.scheduleWatchBuild(path)
    }
  })
  const restorePhase = (): 'idle' | 'opening' | 'tabs' => {
    if (!projectDocuments.activation.pending()) return 'idle'
    return workspace.project() ? 'tabs' : 'opening'
  }
  const configEditor = createConfigEditor(lifetime, documents)
  return { projectDocuments, restorePhase, configEditor }
}

export function watchProject(options: {
  workspace: Workspace
  panels: Panels
  persistentStorage: PersistentStorage | null
  toast: NotificationSink
  git: Pick<ReturnType<typeof useIdeGitStatus>, 'onGitStatusChange'>
  status: Pick<ReturnType<typeof trackFiles>, 'forgetFile' | 'reset'>
}) {
  const { workspace, panels, persistentStorage, toast, git, status } = options
  const resetStatus = () => {
    git.onGitStatusChange(null)
    status.reset()
  }
  let displayedProjectId: string | undefined
  createEffect(
    () => workspace.project()?.id,
    id => {
      untrack(() => {
        if (id && id !== displayedProjectId) {
          writeStored(persistentStorage, 'salp-last-workspace-id', id)
          panels.onProjectOpened()
          resetStatus()
        }
        if (!id) {
          status.forgetFile()
          panels.onProjectClosed()
          resetStatus()
        }
        displayedProjectId = id
      })
    },
    { defer: true }
  )
  createEffect(
    () => workspace.error(),
    message => {
      if (message)
        untrack(() =>
          toast.add({
            title: 'Workspace error',
            description: message,
            color: 'error',
            icon: 'i-lucide-alert-triangle'
          })
        )
    },
    { defer: true }
  )
}
