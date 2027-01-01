import type { PersistentStorage } from '~/shared/persistentStorage'
import { useIdeFileIntake } from './useIdeFileIntake'
import { useIdeFileOpeners } from './useIdeFileOpeners'
import { preferenceSnapshot } from '~/settings/idePreferences'
import { useProjectFiles } from './useProjectFiles'
import { useIdePreviewServices } from './useIdePreviewServices'
import { useIdeFileMutations } from './useIdeFileMutations'
import { useProjectSearch } from '~/workbench/search/useProjectSearch'
import { useCommandBarSearch } from '~/shell/commandBar/useCommandBarSearch'
import type { EditorCommands } from '~/workbench/editor/useSalpEditorWorkspace'
import { createSignal, onCleanup } from '@solidjs/signals'
import type { Build } from '~/builds/projectBuild'
import { useIdeGitStatus } from '~/workbench/sourceControl/useIdeGitStatus'
import type { Layout } from '~/session/layout'
import {
  restoreProject,
  watchProject,
  type EditorProject,
  type ProjectServices
} from '~/session/project'
import { createSavedGroups } from '~/session/documents'
import { createFileCommands, trackFiles, watchGit } from '~/session/files'
import { answerLanguageRequests } from '~/language/projectDiagnostics'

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
    Parameters<typeof restoreProject>[0],
    'languageService' | 'editorPrefs' | 'idePrefs' | 'toast'
  > & {
    startupSettled(): boolean
    persistentStorage: PersistentStorage | null
  }
) {
  const { languageService, editorPrefs, idePrefs, toast, persistentStorage, startupSettled } =
    options
  const { documents, lifetime, openedFiles, config, workspace } = project
  const status = trackFiles(project)
  const { activeFilePath, refreshExplorer } = status
  const git = useIdeGitStatus({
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
  const mutations = useIdeFileMutations({
    lifetime,
    documents,
    publisher,
    updateFileReferences: languageService.updateFileReferences,
    toast
  })
  const savedTabGroups = createSavedGroups({
    project,
    syncMode: idePrefs.savedTabGroupSync,
    refreshGitStatus: refreshGitStatusQuietly
  })
  const { projectDocuments, restorePhase, editorFiles } = restoreProject({
    project,
    config,
    publisher,
    languageService,
    editorPrefs,
    idePrefs,
    toast,
    refreshExplorer
  })

  // Previews, and opening files
  const previewServices = useIdePreviewServices({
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
  const fileOpeners = useIdeFileOpeners({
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
  answerLanguageRequests(project, languageService, {
    openFileLocation: fileOpeners.openFileLocation,
    captureFileChangeNotifications: publisher.captureFileChangeNotifications,
    rename: mutations.applyExplorerMutation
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
  const fileIntake = useIdeFileIntake({
    workspace,
    lifetime,
    documents,
    files: openedFiles,
    toast,
    initialWorkspaceReady: projectDocuments.activation.ready,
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
    restorePhase,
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
