import { createConfigEditor } from '~/project/configEditor'
import type { EditorDefinition } from '~/workbench/editor/defineEditor'
import { EditorCatalog } from '~/workbench/editor/editorCatalog'
import { createEffect, createMemo, setContext, untrack } from '@solidjs/signals'
import { useFolderSetupPrompt } from '~/project/useFolderSetupPrompt'
import { createEditorFiles } from '~/files/editorFiles'
import type { useLanguageService } from '~/language/useLanguageService'
import type { useEditorPrefs } from '~/settings/useEditorPrefs'
import type { useAppPrefs } from '~/settings/useAppPrefs'
import { createWorkspaceDocuments } from '~/files/useWorkspaceDocuments'
import type { useGitStatus } from '~/workbench/sourceControl/useGitStatus'
import type { useShellPanels } from '~/shell/useShellPanels'
import type { ProjectFiles } from '~/files/useProjectFiles'
import { useProjectConfig, type ProjectConfig } from '~/project/useProjectConfig'
import { useOpenedFileConflicts } from '~/files/useOpenedFileConflicts'
import { useProjectDocumentServices } from '~/files/useProjectDocumentServices'
import { useProjectWorkspace } from '~/project/useProjectWorkspace'
import { VoxelClipboardKey } from '~/workbench/editor/voxelClipboardModel'
import type { NotificationSink } from '~/shell/notifications/notifications'
import { createOpenedFileStore } from '~/files/openedFiles'
import { readStored, writeStored, type PersistentStorage } from '~/shared/persistentStorage'
import type { ProjectLifetime } from '~/project/projectOperation'
import { WorkspaceDocumentsKey } from '~/workbench/editor/injectionKeys'
import type { trackFiles } from './files'

export type ProjectServices = Pick<
  ReturnType<typeof createProject>,
  'workspace' | 'documents' | 'lifetime' | 'openedFiles' | 'config' | 'configEditor' | 'native'
>
export type ProjectScope = Pick<ProjectServices, 'workspace' | 'documents' | 'lifetime'>
export type EditorProject = ProjectScope & Pick<ProjectServices, 'openedFiles'>
type Workspace = ReturnType<typeof useProjectWorkspace>
type Panels = ReturnType<typeof useShellPanels>

export function createProject(
  persistentStorage: PersistentStorage | null,
  definitions: readonly EditorDefinition[]
) {
  const editors = new EditorCatalog(definitions)
  const openedFiles = createOpenedFileStore(editors.tabs)
  const documents = createWorkspaceDocuments(editors, openedFiles)
  const { activeProject } = documents
  const lifetime: ProjectLifetime = activeProject
  setContext(WorkspaceDocumentsKey, documents)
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
    native: createMemo(
      () => workspace.runtimeKind() === 'tauri' && workspace.project()?.origin === 'native'
    ),
    config: useProjectConfig({ workspace, lifetime }),
    configEditor: createConfigEditor(lifetime, documents),
    fileConflicts: useOpenedFileConflicts(openedFiles, documents),
    initialProjectId,
    folderSetup,
    workspace,
    lifetime
  }
}

export function createProjectDocuments({
  project: { workspace, documents, lifetime },
  config,
  publisher,
  languageService,
  editorPrefs,
  appPrefs,
  toast,
  refreshExplorer
}: {
  languageService: ReturnType<typeof useLanguageService>
  editorPrefs: ReturnType<typeof useEditorPrefs>
  appPrefs: ReturnType<typeof useAppPrefs>
  project: ProjectScope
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
      return appPrefs.formatOnSaveJson()
    },
    get formatOnSaveJsonc() {
      return appPrefs.formatOnSaveJsonc()
    },
    get formatOnSaveMcfunction() {
      return appPrefs.formatOnSaveMcfunction()
    },
    get formatOnSaveScript() {
      return appPrefs.formatOnSaveScript()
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
  return { projectDocuments, editorFiles }
}

export function watchProject(options: {
  workspace: Workspace
  panels: Panels
  persistentStorage: PersistentStorage | null
  toast: NotificationSink
  git: Pick<ReturnType<typeof useGitStatus>, 'onGitStatusChange'>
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
