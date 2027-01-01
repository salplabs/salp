import { untrack } from '@solidjs/signals'
import { scriptDebugging } from '#host/debugger'
import { useIdeAppActions, type IdeAppActionsOptions } from '~/shell/useIdeAppActions'
import type { useCommandBarSearch } from '~/shell/useCommandBarSearch'
import type { useProjectSearch } from '~/project/useProjectSearch'
import type { useProjectExport } from '~/builds/useProjectExport'
import type { ProjectConfig } from '~/project/useProjectConfig'
import type { useIdeFileOpeners } from '~/files/useIdeFileOpeners'
import type { createFeatureTabs } from './documents'
import type { useIdeFileIntake } from '~/files/useIdeFileIntake'
import type { ProjectFiles } from '~/files/useProjectFiles'
import type { SidebarRequests } from '~/shell/useSidebarRequests'
import type { useLanguageService } from '~/language/useLanguageService'
import type { SidebarHost } from '~/shared/sidebarHost'
import { agentToolkits } from '~/features/featureComposition'
import { useIdeAgent } from '~/workbench/agent/useIdeAgent'
import { updatePreference } from '~/utils/idePreferences'
import type { Project, createLibrary } from './project'
import type {
  createLayout,
  createPanelLayout,
  createSidebarLayout,
  createLayoutDialogs
} from './layout'
import type { createWorldDiscovery } from './worlds'
import type { Builds, BuildTargets } from './build'
import type { createDebugger } from './output'
import type { createFeatures } from './features'
import type { trackFiles } from './files'

export function commandSources(
  dialogs: ReturnType<typeof createLayoutDialogs>,
  commandBar: ReturnType<typeof useCommandBarSearch>,
  config: ProjectConfig,
  { featureTabProject, explorerFeatureGroups }: ReturnType<typeof createFeatureTabs>,
  openFile: ReturnType<typeof useIdeFileOpeners>['openExplorerFile']
) {
  return {
    open: dialogs.commandBarOpen,
    mode: dialogs.commandBarMode,
    setOpen: dialogs.setCommandBarOpen,
    setMode: dialogs.setCommandBarMode,
    featureGroups: featureTabProject.groups,
    featureGroupsReady: featureTabProject.ready,
    featureGroupsRevision: featureTabProject.revision,
    featureGroupsLoading: featureTabProject.loading,
    featureGroupsError: featureTabProject.error,
    refreshFeatureGroups: featureTabProject.refresh,
    openFeatureGroup: (key: string, path: string) => explorerFeatureGroups.open(path, key),
    resolveProjectFileIcon: config.resolveProjectFileIcon,
    commandFiles: commandBar.commandFiles,
    commandFilesLoading: commandBar.commandFilesLoading,
    commandSymbols: commandBar.commandSymbols,
    commandSymbolsLoading: commandBar.commandSymbolsLoading,
    workspaceSymbols: commandBar.workspaceSymbols,
    workspaceSymbolsLoading: commandBar.workspaceSymbolsLoading,
    searchWorkspaceSymbols: commandBar.searchWorkspaceSymbols,
    openCommandSymbol: commandBar.openCommandSymbol,
    openFile
  }
}

type ActionSources = {
  project: Project
  layout: ReturnType<typeof createLayout>
  config: ProjectConfig
  targets: BuildTargets
  featureStudio: ReturnType<typeof createFeatures>['featureStudio']
}

export function createActions(
  options: ActionSources &
    Pick<
      IdeAppActionsOptions,
      | 'navigation'
      | 'editor'
      | 'toast'
      | 'withDirtyGuard'
      | 'revertActive'
      | 'restartLanguageServer'
      | 'lint'
      | 'agentActions'
    > & {
      builds: Builds
      projectExport: ReturnType<typeof useProjectExport>
      panelLayout: ReturnType<typeof createPanelLayout>
      sidebarLayout: ReturnType<typeof createSidebarLayout>
      dialogs: ReturnType<typeof createLayoutDialogs>
      library: ReturnType<typeof createLibrary>
      worlds: ReturnType<typeof createWorldDiscovery>
      debugging: ReturnType<typeof createDebugger>
      status: ReturnType<typeof trackFiles>
      fileIntake: ReturnType<typeof useIdeFileIntake>
      sidebarRequests: SidebarRequests
    }
) {
  const {
    project: { workspace, documents },
    layout: { panels },
    projectExport,
    config,
    panelLayout,
    sidebarLayout,
    targets,
    featureStudio,
    dialogs,
    library,
    worlds,
    fileIntake,
    editor,
    toast,
    withDirtyGuard,
    restartLanguageServer
  } = options
  const { hasEditor, activeFilePath, dirtyCount } = options.status
  const { scriptDebugger, showDebugger } = options.debugging
  const { toggleConsole, showLibrary, openConsole, showLanguageServerLog, showProblems } =
    panelLayout
  const { openCommandBar, openProfileSettings, openServerSettings } = dialogs
  const { toggleSidebar, toggleSecondarySidebar, focusOrToggleSidebarPane } = sidebarLayout
  const { bdsServer } = options.builds.server
  const { selectProfile } = options.builds.profile
  const { minecraftSync, deviceLink, liveReload, buildMethod, userBuild, launchDedicatedServer } =
    targets
  const { exportPackAction, exportTemplateAction, exportWorldAction } = projectExport
  /** The selected text that "Find in Files" starts with, if it is short and on a single line. */
  function selectionSearchSeed(): string | null {
    const text = typeof document === 'undefined' ? '' : (document.getSelection()?.toString() ?? '')
    return text && !text.includes('\n') && text.length <= 200 ? text : null
  }
  const { ideActions, actionContext } = useIdeAppActions({
    agentActions: options.agentActions,
    clipboardTarget: sidebarLayout.clipboardTarget,
    navigation: options.navigation,
    workspace,
    hasEditor,
    openFiles: () => fileIntake.pick(),
    importFiles: () => fileIntake.pickImport(),
    workspaceHistory: direction =>
      documents.controller.ownsHistory(direction, activeFilePath())
        ? documents.controller
        : undefined,
    editor,
    dirtyCount,
    // These change when the availability of an editor action, such as undo, can change.
    editorRevision: () => documents.tabState.revision() + documents.historyRevision(),
    discoveredWorlds: worlds.installed,
    toast,
    withDirtyGuard,
    revertActive: options.revertActive,
    openProjectCreation: library.openProjectCreation,
    toggleSidebarPane: focusOrToggleSidebarPane,
    sidebarContent: panels.sidebarContent,
    isSidebarPaneActive: panels.isPaneVisible,
    toggleSidebar,
    toggleSecondarySidebar,
    openRecentProject: library.openRecent,
    toggleConsole,
    showLibrary,
    openCommandBar,
    openConsole,
    restartLanguageServer,
    showLanguageServerLog,
    showProblems,
    build: userBuild,
    profile: {
      current: workspace.buildProfile,
      async choose(name) {
        await selectProfile(name)
        // The user has chosen where to test, so Build no longer asks.
        updatePreference('askBuildProfile', false)
      },
      edit: openProfileSettings
    },
    lint: options.lint,
    dedicatedServer: {
      available: bdsServer.available,
      running: bdsServer.active,
      launch: launchDedicatedServer,
      stop: () => void bdsServer.stop(),
      restart: () => void bdsServer.restart(),
      showOptions: openServerSettings
    },
    debuggerActions:
      scriptDebugger &&
      (() =>
        scriptDebugging!.actions(
          scriptDebugger,
          async () => {
            showDebugger()
            if (scriptDebugger.status() === 'idle') await scriptDebugger.start()
          },
          { connected: liveReload.connected, reloadScripts: () => void liveReload.reload('reload') }
        )),
    newFile: () => options.sidebarRequests.requestCreate('file'),
    findInFiles: () => options.sidebarRequests.focusSearch({ seed: selectionSearchSeed() }),
    exportPackAction,
    developmentExportAction: projectExport.developmentExportAction,
    openExportDialog: projectExport.openExportDialog,
    sendToDeviceAction:
      untrack(workspace.runtimeKind) === 'tauri' ? () => void deviceLink.show() : undefined,
    sendToDeviceAvailable: () => deviceLink.available() && workspace.project() !== null,
    connectMinecraftAction:
      untrack(workspace.runtimeKind) === 'tauri' ? () => liveReload.show() : undefined,
    connectMinecraftAvailable: () => liveReload.available(),
    reloadMinecraftAction:
      untrack(workspace.runtimeKind) === 'tauri' ? () => void liveReload.reload() : undefined,
    leaveMinecraftWorldAction:
      untrack(workspace.runtimeKind) === 'tauri' ? () => void liveReload.leaveWorld() : undefined,
    leaveMinecraftWorldAvailable: () => liveReload.canLeaveWorld(),
    exportProfileAction: projectExport.exportProfileAction,
    buildProfiles: config.buildProfiles,
    buildDownloads: buildMethod.exports,
    templateWorlds: worlds.targets,
    worldDiscovery: worlds.status,
    exportTemplateAction,
    exportWorldAction,
    refreshProjectContext: config.refreshProjectContext,
    openFeatureStudio: kind => featureStudio.open({ kind }),
    openSettings: dialogs.openSettings,
    openAbout: () => dialogs.setAboutOpen(true),
    minecraftSync,
    startGuidedTour: dialogs.startGuidedTour
  })
  return { ideActions, actionContext }
}

export function connectAgent(
  options: ActionSources & {
    ready(): boolean
    projectSearch: ReturnType<typeof useProjectSearch>
    sidebarHost: SidebarHost
    languageService: ReturnType<typeof useLanguageService>
    projectFiles: ProjectFiles
  }
) {
  const {
    project: { workspace, documents, lifetime },
    layout: { panels },
    projectSearch,
    targets: { draftTests },
    featureStudio,
    sidebarHost,
    languageService,
    projectFiles
  } = options
  return useIdeAgent({
    ready: options.ready,
    projectNow: workspace.projectNow,
    sidebarHost,
    workspace: {
      captureOperation: lifetime.capture,
      documents,
      sidebarHost,
      languageService,
      listProjectFiles: projectFiles.list,
      findProjectMatches: projectSearch.findProjectMatches,
      featurePlanner: featureStudio.planner,
      toolkits: agentToolkits
    },
    bridge: {
      openThreadTab(threadId, title) {
        panels.showPanel('editor')
        documents.openAgentThread({ threadId, title })
      },
      closeThreadTab(threadId) {
        documents.closeAgentThread(threadId)
      },
      retitleThreadTab(threadId, title) {
        documents.groupStore.retitleAgent(threadId, title)
      },
      openReviewTab(threadId, file) {
        panels.showPanel('editor')
        documents.openAgentReview({ threadId, file })
      },
      drafts: draftTests
    }
  })
}
