import { createEffect, createSignal, setContext, untrack } from '@solidjs/signals'
import { parseIdeProjectConfig, parseJsonc } from '@salplabs/ide-runtime/browser'
import { useFolderSetupPrompt } from '~/project/useFolderSetupPrompt'
import { createEditorFiles } from '~/files/editorFiles'
import type { useLanguageService } from '~/language/useLanguageService'
import type { useEditorPrefs } from '~/settings/useEditorPrefs'
import type { useIdePrefs } from '~/settings/useIdePrefs'
import type { Closing } from '~/files/closing'
import { createIdeDocuments, type IdeDocuments } from '~/files/useIdeDocuments'
import type { useIdeGitStatus } from '~/workbench/sourceControl/useIdeGitStatus'
import type { useIdePanels } from '~/shell/useIdePanels'
import type { ProjectFiles } from '~/files/useProjectFiles'
import type { ProjectConfig } from '~/project/useProjectConfig'
import { useOpenedFileConflicts } from '~/files/useOpenedFileConflicts'
import { useProjectDocumentServices } from '~/files/useProjectDocumentServices'
import { useProjectPackIcons } from '~/project/library/useProjectPackIcons'
import { useProjectWorkspace } from '~/project/useProjectWorkspace'
import { VoxelClipboardKey } from '~/workbench/editor/voxelClipboardModel'
import type { CreateProjectResult, LibraryCreateRequest } from '~/project/library/libraryTypes'
import type { NotificationSink } from '~/shell/notifications/notifications'
import { createOpenedFileStore } from '~/files/openedFiles'
import { readStored, writeStored, type PersistentStorage } from '~/shared/persistentStorage'
import { editProjectJson } from '~/files/projectFiles'
import type { ProjectLifetime } from '~/project/projectOperation'
import { IdeDocumentsKey } from '~/workbench/editor/ideInjectionKeys'
import type { trackFiles } from './files'
import { isMobileViewport } from './layout'

export type ProjectServices = ReturnType<typeof createProject>
type Workspace = ReturnType<typeof useProjectWorkspace>
type Panels = ReturnType<typeof useIdePanels>

export function createProject(persistentStorage: PersistentStorage | null) {
  const openedFiles = createOpenedFileStore()
  const documents = createIdeDocuments(openedFiles)
  const { activeProject } = documents
  const lifetime: ProjectLifetime = activeProject
  setContext(IdeDocumentsKey, documents)
  setContext(VoxelClipboardKey, documents.voxelClipboard)
  const initialProjectId = readStored(persistentStorage, 'salp-last-workspace-id')
  const folderSetup = useFolderSetupPrompt()
  const workspace = useProjectWorkspace({
    initialProjectId,
    openProject: activeProject,
    confirmFolderSetup: folderSetup.ask
  })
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
  config,
  publisher,
  languageService,
  editorPrefs,
  idePrefs,
  toast,
  refreshExplorer
}: {
  languageService: ReturnType<typeof useLanguageService>
  editorPrefs: ReturnType<typeof useEditorPrefs>
  idePrefs: ReturnType<typeof useIdePrefs>
  project: ProjectServices
  config: ProjectConfig
  publisher: ProjectFiles['publisher']
  toast: NotificationSink
  refreshExplorer(): void
}) {
  const editorFiles = createEditorFiles({
    documents,
    get lspClient() {
      return languageService.client()
    },
    toFileUri: path =>
      languageService.connection() ? (languageService.toFileUri(path) ?? path) : null,
    get tabSize() {
      return editorPrefs.tabSize()
    },
    get indentSpaces() {
      return config.indentSpaces()
    },
    get formatOnSaveJson() {
      return idePrefs.formatOnSaveJson()
    },
    get formatOnSaveJsonc() {
      return idePrefs.formatOnSaveJsonc()
    },
    get formatOnSaveMcfunction() {
      return idePrefs.formatOnSaveMcfunction()
    },
    get formatOnSaveScript() {
      return idePrefs.formatOnSaveScript()
    }
  })
  const projectDocuments = useProjectDocumentServices({
    workspace,
    lifetime,
    documents,
    editor: editorFiles,
    ...publisher,
    refreshProjectContext: config.refreshProjectContext,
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
  return { projectDocuments, restorePhase, configEditor, editorFiles }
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
