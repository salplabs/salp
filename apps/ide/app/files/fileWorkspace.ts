import type { PersistentStorage } from '~/shared/persistentStorage'
import { useFileIntake } from './useFileIntake'
import { useFileOpeners } from './useFileOpeners'
import { preferenceSnapshot } from '~/settings/preferences'
import { useProjectFiles } from './useProjectFiles'
import { usePreviewServices } from './usePreviewServices'
import { useFileMutations } from './useFileMutations'
import { useProjectSearch } from '~/workbench/search/useProjectSearch'
import { useCommandBarSearch } from '~/shell/commandBar/useCommandBarSearch'
import type { EditorCommands } from '~/workbench/editor/useSalpEditorWorkspace'
import { createSignal, onCleanup } from '@solidjs/signals'
import type { Build } from '~/builds/projectBuild'
import { useGitStatus } from '~/workbench/sourceControl/useGitStatus'
import type { Layout } from '~/session/layout'
import {
  createProjectDocuments,
  watchProject,
  type EditorProject,
  type ProjectServices
} from '~/session/project'
import { createSavedGroups } from '~/session/documents'
import { createFileCommands, trackFiles, watchGit } from '~/session/files'
import { useProjectActivation } from '~/project/useProjectActivation'
import { connectLanguageService } from '~/language/projectDiagnostics'

export type FileWorkspace = ReturnType<typeof createFileWorkspace>

/** What editors and the sidebar share when they open or change files. */
export type EditingFiles = Pick<
  FileWorkspace,
  | 'projectFiles'
  | 'projectDocuments'
  | 'previewServices'
  | 'mutations'
  | 'fileOpeners'
  | 'files'
  | 'fileIntake'
>

export function createFileWorkspace(
  project: EditorProject & Pick<ProjectServices, 'config'>,
  {
    panels,
    dialogs,
    gitStatusPanelVisible
  }: Pick<Layout, 'panels' | 'dialogs' | 'gitStatusPanelVisible'>,
  build: Pick<Build['build'], 'state' | 'snapshot' | 'scheduleWatchBuild'>,
  options: Pick<
    Parameters<typeof createProjectDocuments>[0],
    'languageService' | 'editorPrefs' | 'appPrefs' | 'toast'
  > & {
    startupSettled(): boolean
    persistentStorage: PersistentStorage | null
  }
) {
  const { languageService, editorPrefs, appPrefs, toast, persistentStorage, startupSettled } =
    options
  const { documents, lifetime, openedFiles, config, workspace } = project
  const status = trackFiles(project)
  const { activeFilePath, refreshExplorer } = status
  const git = useGitStatus({
    project: workspace.project,
    projectNow: workspace.projectNow,
    panelVisible: gitStatusPanelVisible
  })
  watchGit(workspace, panels, startupSettled, git.refreshGitStatusQuietly)
  const { refreshGitStatusQuietly } = git
  const [editor, setEditor] = createSignal<EditorCommands | null>(null)
  // Changes to project files, saving and recovery
  const projectFiles = useProjectFiles({
    project,
    languageService,
    scheduleWatchBuild: build.scheduleWatchBuild,
    refreshGitStatus: refreshGitStatusQuietly
  })
  const { publisher } = projectFiles
  const mutations = useFileMutations({
    lifetime,
    documents,
    publisher,
    updateFileReferences: languageService.updateFileReferences,
    toast
  })
  const savedTabGroups = createSavedGroups({
    project,
    syncMode: appPrefs.savedTabGroupSync,
    refreshGitStatus: refreshGitStatusQuietly
  })
  const { projectDocuments, editorFiles } = createProjectDocuments({
    project,
    config,
    publisher,
    languageService,
    editorPrefs,
    appPrefs,
    toast,
    refreshExplorer
  })

  // Previews, and opening files
  const previewServices = usePreviewServices({
    build,
    lifetime,
    documents,
    openedFiles,
    languageService,
    files: projectFiles,
    refreshGitStatus: refreshGitStatusQuietly,
    packRoots: config.packRoots,
    settleEdits: projectDocuments.flushOverlays,
    projectNamespace: config.projectNamespace,
    fileCreated: refreshExplorer
  })
  /** What the studios read, if there is a file to open. */
  const contextsNow = () =>
    workspace.hasProject() || openedFiles.count() ? documents.resources.services.contexts : null
  const fileOpeners = useFileOpeners({
    panels,
    languageService,
    editor,
    requestFeatureGroup: previewServices.requestFeatureGroup,
    workspace,
    documents,
    openedFiles,
    modelPreviewContext: () => contextsNow()?.model ?? null,
    textureContext: () => contextsNow()?.texture ?? null,
    structureRoot: () => config.packRoots().behaviorPack ?? 'BP',
    savedGroups: {
      enabled: () => preferenceSnapshot().openSavedGroupForFile,
      openForFile: savedTabGroups.openForFile
    }
  })
  onCleanup(documents.subscribeMoves(fileOpeners.navigation.move))

  const files = createFileCommands({
    project,
    fileOpeners,
    panels,
    toast,
    scheduleWatchBuild: build.scheduleWatchBuild
  })
  const { restart: restartLanguageServer } = connectLanguageService(project, languageService, {
    openFileLocation: fileOpeners.openFileLocation,
    captureFileChangeNotifications: publisher.captureFileChangeNotifications,
    rename: mutations.applyExplorerMutation
  })

  const selected = workspace.activate(projectDocuments.closing.protection)
  const activation = useProjectActivation({
    workspace: selected,
    recovery: projectDocuments.recovery,
    report: cause => console.error('[salp] Initial workspace restore failed', cause)
  })
  const commandBar = useCommandBarSearch({
    lifetime,
    queries: previewServices.queries,
    editor,
    commandBarOpen: dialogs.commandBarOpen,
    activeFilePath,
    openExplorerFile: fileOpeners.openExplorerFile,
    listProjectFiles: projectFiles.list
  })
  const projectSearch = useProjectSearch({
    lifetime,
    documents,
    toast,
    markProjectIndexDirty: publisher.markProjectIndexDirty
  })
  const { packRoots, refreshProjectContext } = config
  const { captureFileChangeNotifications, markProjectIndexDirty } = publisher
  const fileIntake = useFileIntake({
    workspace: selected,
    lifetime,
    documents,
    files: openedFiles,
    toast,
    initialWorkspaceReady: activation.ready,
    packRoots,
    open: (path, placement) =>
      fileOpeners.openExplorerFile(path, {
        preview: false,
        ...(placement?.mode === 'open'
          ? { targetGroupId: placement.groupId }
          : placement
            ? { beside: { groupId: placement.groupId, side: placement.mode } }
            : {})
      }),
    captureFileChangeNotifications,
    async refresh() {
      markProjectIndexDirty()
      refreshExplorer()
      await refreshProjectContext()
      void refreshGitStatusQuietly()
    }
  })
  watchProject({ workspace, panels, persistentStorage, toast, git, status })
  return {
    status,
    git,
    projectFiles,
    mutations,
    projectDocuments,
    workspace: selected,
    activation,
    restartLanguageServer,
    editorFiles,
    previewServices,
    fileOpeners,
    files,
    savedTabGroups,
    fileIntake,
    commandBar,
    projectSearch,
    editor,
    setEditor
  }
}
