import type { useIdeFileOpeners } from '~/composables/useIdeFileOpeners'
import type { useIdeFileIntake } from '~/composables/useIdeFileIntake'
import type { useIdeGitStatus } from '~/composables/useIdeGitStatus'
import type { PreviewServices } from '~/composables/useIdePreviewServices'
import type { ProjectFiles } from '~/composables/useProjectFiles'
import type { useIdeProjectCommands } from '~/composables/useIdeProjectCommands'
import type { ProjectConfig } from '~/composables/useProjectConfig'
import type { useLanguageService } from '~/composables/useLanguageService'
import { useIdeSidebarHost } from '~/composables/useIdeSidebarHost'
import { useUnusedFiles } from '~/composables/useUnusedFiles'
import { preferenceSnapshot } from '~/utils/idePreferences'
import type { createFileCommands, trackFiles } from './files'
import type { createLayout, createPanelLayout } from './layout'
import type { createCreation } from './creation'
import type { Project } from './project'

type SidebarOptions = Parameters<typeof useIdeSidebarHost>[0]

export function createSidebar(
  options: Pick<
    SidebarOptions,
    | 'featureGroups'
    | 'duplicateFeature'
    | 'vanillaImport'
    | 'worldRoots'
    | 'problems'
    | 'extensionHost'
    | 'requests'
    | 'setClipboardTarget'
    | 'revealPathInEditor'
    | 'requestClose'
    | 'applyMutation'
    | 'withDirtyGuard'
    | 'withFileGuard'
  > & {
    project: Project
    status: ReturnType<typeof trackFiles>
    layout: ReturnType<typeof createLayout>
    panelLayout: ReturnType<typeof createPanelLayout>
    languageService: ReturnType<typeof useLanguageService>
    previewServices: PreviewServices
    projectFiles: ProjectFiles
    projectCommands: ReturnType<typeof useIdeProjectCommands>
    config: ProjectConfig
    fileOpeners: ReturnType<typeof useIdeFileOpeners>
    fileIntake: ReturnType<typeof useIdeFileIntake>
    files: ReturnType<typeof createFileCommands>
    git: ReturnType<typeof useIdeGitStatus>
    creation: ReturnType<typeof createCreation>
  }
) {
  const {
    project: { workspace, documents, lifetime },
    layout: { panels },
    panelLayout: { showServerPanel },
    languageService,
    previewServices,
    projectFiles,
    projectCommands,
    fileOpeners,
    fileIntake,
    git,
    creation
  } = options
  const {
    openSidebarFileWith,
    openGitDiff,
    onGitWorktreeChanged,
    revealInFileManager,
    revealNativePath
  } = options.files
  const {
    searchLoading,
    searchError,
    searchMatches,
    exportTemplateAction,
    exportWorldAction,
    onProjectSearch,
    onProjectReplace
  } = projectCommands
  const { gitStatus, gitStatusByPath, refreshGitStatus, onGitStatusChange } = git
  const unusedFiles = useUnusedFiles({
    enabled: () => preferenceSnapshot().explorerUnusedHints,
    project: () => workspace.projectNow(),
    revision: () => [
      languageService.indexReady(),
      languageService.indexRevision(),
      languageService.builtRevision(),
      projectFiles.revision()
    ],
    request: previewServices.requestUnusedFiles
  })
  return useIdeSidebarHost({
    featureGroups: options.featureGroups,
    duplicateFeature: options.duplicateFeature,
    vanillaImport: options.vanillaImport,
    project: workspace.project,
    projectNow: workspace.projectNow,
    subscribeProjectChange: workspace.subscribeProjectChange,
    lifetime,
    runtimeKind: workspace.runtimeKind,
    documents,
    activePath: options.status.activeFilePath,
    packRoots: options.config.packRoots,
    worldRoots: options.worldRoots,
    refreshRevision: options.status.explorerRevision,
    problems: options.problems,
    unusedFiles,
    gitStatus,
    gitStatusByPath,
    extensionHost: options.extensionHost,
    searchLoading,
    searchError,
    searchMatches,
    clearSearch: projectCommands.clearProjectSearch,
    listProjectFiles: projectFiles.listShown,
    resolveFileIcon: options.config.resolveProjectFileIcon,
    openFile: fileOpeners.openExplorerFile,
    importFiles: fileIntake.importFiles,
    pickImportFiles: fileIntake.pickImport,
    openWith: openSidebarFileWith,
    setClipboardTarget: options.setClipboardTarget,
    revealPathInEditor: options.revealPathInEditor,
    requests: options.requests,
    showEditor: () => panels.showPanel('editor'),
    requestClose: options.requestClose,
    applyMutation: options.applyMutation,
    revealInFileManager,
    revealNativePath,
    createTexture: creation.texture.show,
    createStructure: creation.structure.show,
    createJigsaw: creation.jigsaw.show,
    createWorld: creation.world.show,
    createServerWorld: creation.world.showServer,
    openServerPanel: showServerPanel,
    previewWorld: fileOpeners.openWorldPreviewFile,
    exportWorldTemplate: exportTemplateAction,
    exportWorld: exportWorldAction,
    refreshGitStatus,
    setGitStatus: onGitStatusChange,
    openDiff: openGitDiff,
    worktreeChanged: onGitWorktreeChanged,
    withDirtyGuard: options.withDirtyGuard,
    withFileGuard: options.withFileGuard,
    find: query => onProjectSearch(query),
    replace: (query, replacement, paths) => onProjectReplace(query, replacement, paths)
  })
}
