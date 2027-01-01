import { untrack } from '@solidjs/signals'
import { scriptDebugging } from '#host/debugger'
import { useIdeAppActions, type IdeAppActionsOptions } from '~/shell/actions/useIdeAppActions'
import type { useCommandBarSearch } from '~/shell/commandBar/useCommandBarSearch'
import type { useProjectSearch } from '~/workbench/search/useProjectSearch'
import type { useProjectExport } from '~/builds/useProjectExport'
import type { ProjectConfig } from '~/project/useProjectConfig'
import type { useIdeFileOpeners } from '~/files/useIdeFileOpeners'
import type { createFeatureTabs } from './documents'
import type { useIdeFileIntake } from '~/files/useIdeFileIntake'
import type { ProjectFiles } from '~/files/useProjectFiles'
import type { SidebarRequests } from '~/shell/sidebar/useSidebarRequests'
import type { useLanguageService } from '~/language/useLanguageService'
import type { SidebarHost } from '~/shell/sidebar/sidebarHost'
import { agentToolkits } from '~/features/featureComposition'
import { useIdeAgent } from '~/workbench/agent/useIdeAgent'
import { updatePreference } from '~/settings/idePreferences'
import type { ProjectServices, createLibrary } from './project'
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
    features: featureTabProject,
    search: commandBar,
    openFeatureGroup: (key: string, path: string) => explorerFeatureGroups.open(path, key),
    resolveProjectFileIcon: config.resolveProjectFileIcon,
    openFile
  }
}

type ActionSources = {
  project: ProjectServices
  layout: ReturnType<typeof createLayout>
  config: ProjectConfig
  targets: BuildTargets
  featureStudio: ReturnType<typeof createFeatures>['featureStudio']
}

export function createActions(
  options: ActionSources &
    Pick<IdeAppActionsOptions['view'], 'navigation' | 'restartLanguageServer'> &
    Pick<IdeAppActionsOptions['file'], 'editor' | 'toast' | 'withDirtyGuard' | 'revertActive'> &
    Pick<IdeAppActionsOptions['build'], 'lint'> &
    Pick<IdeAppActionsOptions, 'agentActions'> & {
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
  const { focusOrToggleSidebarPane } = sidebarLayout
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
  const desktop = untrack(workspace.runtimeKind) === 'tauri'
  const active = { editor, hasEditor, toast }
  const targetsForBuild = {
    profile: {
      current: workspace.buildProfile,
      async choose(name: string) {
        await selectProfile(name)
        // The user has chosen where to test, so Build no longer asks.
        updatePreference('askBuildProfile', false)
      },
      edit: openProfileSettings
    },
    buildProfiles: config.buildProfiles,
    sendToDeviceAction: desktop ? () => void deviceLink.show() : undefined,
    sendToDeviceAvailable: () => deviceLink.available() && workspace.project() !== null
  }
  return useIdeAppActions({
    workspace,
    dirtyCount,
    editorRevision: () => documents.tabState.revision() + documents.historyRevision(),
    agentActions: options.agentActions,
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
    edit: {
      ...active,
      clipboardTarget: sidebarLayout.clipboardTarget,
      workspaceHistory: direction =>
        documents.controller.ownsHistory(direction, activeFilePath())
          ? documents.controller
          : undefined,
      findInFiles: () => options.sidebarRequests.focusSearch({ seed: selectionSearchSeed() })
    },
    file: {
      ...active,
      workspace,
      openRecentProject: library.openRecent,
      showLibrary,
      openFiles: () => fileIntake.pick(),
      importFiles: () => fileIntake.pickImport(),
      withDirtyGuard,
      revertActive: options.revertActive,
      openProjectCreation: library.openProjectCreation,
      newFile: () => options.sidebarRequests.requestCreate('file'),
      refreshProjectContext: config.refreshProjectContext,
      openFeatureStudio: kind => featureStudio.open({ kind }),
      openSettings: dialogs.openSettings
    },
    view: {
      editor,
      hasEditor,
      navigation: options.navigation,
      toggleSidebarPane: focusOrToggleSidebarPane,
      isSidebarPaneActive: panels.isPaneVisible,
      toggleSidebarRegion: panelLayout.toggleSidebarRegion,
      toggleConsole,
      openCommandBar,
      restartLanguageServer,
      showLanguageServerLog,
      showProblems
    },
    build: {
      ...targetsForBuild,
      workspace,
      openConsole,
      build: userBuild,
      lint: options.lint,
      exportPackAction,
      developmentExportAction: projectExport.developmentExportAction,
      openExportDialog: projectExport.openExportDialog,
      exportProfileAction: projectExport.exportProfileAction,
      buildDownloads: buildMethod.exports,
      templateWorlds: worlds.targets,
      worldDiscovery: worlds.status,
      exportTemplateAction,
      exportWorldAction
    },
    run: {
      ...targetsForBuild,
      toast,
      discoveredWorlds: worlds.installed,
      minecraftSync,
      dedicatedServer: {
        available: bdsServer.available,
        running: bdsServer.active,
        launch: launchDedicatedServer,
        stop: () => void bdsServer.stop(),
        restart: () => void bdsServer.restart(),
        showOptions: openServerSettings
      },
      connectMinecraftAction: desktop ? () => liveReload.show() : undefined,
      connectMinecraftAvailable: () => liveReload.available(),
      reloadMinecraftAction: desktop ? () => void liveReload.reload() : undefined,
      leaveMinecraftWorldAction: desktop ? () => void liveReload.leaveWorld() : undefined,
      leaveMinecraftWorldAvailable: () => liveReload.canLeaveWorld()
    },
    help: {
      ...active,
      openAbout: () => dialogs.setAboutOpen(true),
      startGuidedTour: dialogs.startGuidedTour
    }
  })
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
