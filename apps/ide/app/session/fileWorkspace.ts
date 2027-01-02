import { useFileIntake } from '~/files/useFileIntake'
import { useFileOpeners, type FileOpenersOptions } from '~/files/useFileOpeners'
import { preferenceSnapshot } from '~/settings/preferences'
import { useProjectFiles } from '~/files/useProjectFiles'
import { usePreviewServices } from '~/files/usePreviewServices'
import { useFileMutations } from '~/files/useFileMutations'
import { onCleanup } from '@solidjs/signals'
import type { Build } from '~/builds/projectBuild'
import { createProjectDocuments, type EditorProject, type ProjectServices } from './project'
import { createSavedGroups } from './documents'
import { createFileCommands } from './files'
import { useProjectActivation } from '~/project/useProjectActivation'
import { connectLanguageService } from '~/language/projectDiagnostics'

type FileConnections = Pick<
  Parameters<typeof createProjectDocuments>[0],
  'languageService' | 'toast'
> & {
  refreshGitStatus(): Promise<unknown>
}

export type FileWorkspace = ReturnType<typeof createFileWorkspace>

export function createFileWorkspace(
  project: EditorProject & Pick<ProjectServices, 'config'>,
  build: Pick<Build['build'], 'state' | 'snapshot' | 'scheduleWatchBuild'>,
  options: FileConnections &
    Pick<Parameters<typeof createProjectDocuments>[0], 'editorPrefs' | 'appPrefs'> & {
      showEditor(): void
      editor: FileOpenersOptions['editor']
    }
) {
  const { languageService, editorPrefs, appPrefs, toast, refreshGitStatus, showEditor, editor } =
    options
  const { documents, lifetime, openedFiles, config, workspace } = project
  // Changes to project files, saving and recovery
  const projectFiles = useProjectFiles({
    project,
    languageService,
    scheduleWatchBuild: build.scheduleWatchBuild,
    refreshGitStatus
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
    refreshGitStatus
  })
  const { projectDocuments, editorFiles } = createProjectDocuments({
    project,
    config,
    publisher,
    languageService,
    editorPrefs,
    appPrefs,
    toast
  })

  // Previews, and opening files
  const previewServices = usePreviewServices({
    build,
    lifetime,
    documents,
    openedFiles,
    languageService,
    files: projectFiles,
    refreshGitStatus,
    packRoots: config.packRoots,
    settleEdits: projectDocuments.flushOverlays,
    projectNamespace: config.projectNamespace
  })
  /** What the studios read, if there is a file to open. */
  const contextsNow = () =>
    workspace.hasProject() || openedFiles.count() ? documents.resources.services.contexts : null
  const fileOpeners = useFileOpeners({
    showEditor,
    waitForIndex: languageService.waitForIndex,
    toast,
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
  onCleanup(fileOpeners.navigation.dispose)
  onCleanup(documents.subscribeMoves(fileOpeners.navigation.move))

  const files = createFileCommands({
    project,
    fileOpeners,
    showEditor,
    toast,
    fileListChanged: publisher.fileListChanged,
    scheduleWatchBuild: build.scheduleWatchBuild
  })
  return {
    projectFiles,
    mutations,
    projectDocuments,
    editorFiles,
    previewServices,
    fileOpeners,
    files,
    savedTabGroups
  }
}

export type ActiveWorkspace = ReturnType<typeof activateWorkspace>

/** Connect file events before restoring tabs. OS file launches wait for the restored layout. */
export function activateWorkspace(
  project: EditorProject & Pick<ProjectServices, 'config'>,
  {
    projectFiles: { publisher },
    projectDocuments,
    fileOpeners,
    mutations
  }: Pick<FileWorkspace, 'projectFiles' | 'projectDocuments' | 'fileOpeners' | 'mutations'>,
  { languageService, toast, refreshGitStatus }: FileConnections
) {
  const { workspace, lifetime, documents, openedFiles, config } = project
  const { captureFileChangeNotifications, fileListChanged } = publisher
  const { restart: restartLanguageServer } = connectLanguageService(project, languageService, {
    openFileLocation: fileOpeners.openFileLocation,
    captureFileChangeNotifications,
    toast,
    fileListChanged,
    rename: mutations.applyExplorerMutation
  })

  const selected = workspace.activate(projectDocuments.closing.protection)
  const activation = useProjectActivation({
    workspace: selected,
    recovery: projectDocuments.recovery,
    report: cause => console.error('[salp] Initial workspace restore failed', cause)
  })
  const { packRoots, refreshProjectContext } = config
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
      fileListChanged()
      await refreshProjectContext()
      void refreshGitStatus()
    }
  })
  return { workspace: selected, activation, fileIntake, restartLanguageServer }
}
