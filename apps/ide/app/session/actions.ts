import { createEffect, createSignal, untrack } from '@solidjs/signals'
import { scriptDebugging } from '#host/debugger'
import { useIdeAppActions, type IdeAppActionsOptions } from '~/composables/useIdeAppActions'
import type { useIdeProjectCommands } from '~/composables/useIdeProjectCommands'
import type { useIdeFileOpeners } from '~/composables/useIdeFileOpeners'
import type { createFeatureTabs } from './documents'
import type { useIdeFileIntake } from '~/composables/useIdeFileIntake'
import type { useIdePreviewServices } from '~/composables/useIdePreviewServices'
import type { useLanguageService } from '~/composables/useLanguageService'
import type { SidebarClipboardTarget, SidebarHost } from '~/shared/sidebarHost'
import { useIdeAgent } from '~/workbench/agent/useIdeAgent'
import type { IdeAction } from '~/utils/actions'
import { updatePreference } from '~/utils/idePreferences'
import { captureProjectOperation } from '~/utils/projectOperation'
import type { Project, createLibrary } from './project'
import type {
  createLayout,
  createPanelLayout,
  createSidebarLayout,
  createLayoutDialogs
} from './layout'
import type { createWorldDiscovery } from './worlds'
import type { createBuildTargets } from './build'
import type { createDebugger } from './output'
import type { createFeatures } from './features'
import type { trackFiles } from './files'

export function commandSources(
  dialogs: ReturnType<typeof createLayoutDialogs>,
  projectCommands: ReturnType<typeof useIdeProjectCommands>,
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
    resolveProjectFileIcon: projectCommands.resolveProjectFileIcon,
    commandFiles: projectCommands.commandFiles,
    commandFilesLoading: projectCommands.commandFilesLoading,
    commandSymbols: projectCommands.commandSymbols,
    commandSymbolsLoading: projectCommands.commandSymbolsLoading,
    workspaceSymbols: projectCommands.workspaceSymbols,
    workspaceSymbolsLoading: projectCommands.workspaceSymbolsLoading,
    searchWorkspaceSymbols: projectCommands.searchWorkspaceSymbols,
    openCommandSymbol: projectCommands.openCommandSymbol,
    openFile
  }
}

type ActionSources = {
  project: Project
  layout: ReturnType<typeof createLayout>
  projectCommands: ReturnType<typeof useIdeProjectCommands>
  targets: ReturnType<typeof createBuildTargets>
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
      | 'restartLanguageServer'
      | 'lint'
      | 'newFile'
    > & {
      panelLayout: ReturnType<typeof createPanelLayout>
      sidebarLayout: ReturnType<typeof createSidebarLayout>
      dialogs: ReturnType<typeof createLayoutDialogs>
      library: ReturnType<typeof createLibrary>
      worlds: ReturnType<typeof createWorldDiscovery>
      debugging: ReturnType<typeof createDebugger>
      status: ReturnType<typeof trackFiles>
      fileIntake: ReturnType<typeof useIdeFileIntake>
      focusSearch(seed: string | null): void
    }
) {
  const {
    project: { workspace, documents },
    layout: { panels, mobileViewport },
    projectCommands,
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
  const {
    toggleSidebar,
    toggleSecondarySidebar,
    focusOrToggleSidebarPane,
    desktopSidebarPaneId,
    desktopSecondaryPaneId,
    mobileSidebarPaneId
  } = sidebarLayout
  const {
    bdsServer,
    minecraftSync,
    deviceLink,
    liveReload,
    buildMethod,
    userBuild,
    selectProfile,
    launchDedicatedServer
  } = targets
  const {
    exportPackAction,
    exportTemplateAction,
    exportWorldAction,
    importPackAction,
    refreshProjectContext
  } = projectCommands
  /** The selected text that "Find in Files" starts with, if it is short and on a single line. */
  function selectionSearchSeed(): string | null {
    const text = typeof document === 'undefined' ? '' : (document.getSelection()?.toString() ?? '')
    return text && !text.includes('\n') && text.length <= 200 ? text : null
  }
  const [clipboardTarget, setClipboardTarget] = createSignal<SidebarClipboardTarget | null>(null, {
    // Menus only need to know what is available. Commands read the current rows when they run.
    equals: (previous, next) =>
      previous?.canCopy === next?.canCopy && previous?.canPaste === next?.canPaste
  })
  // A hidden Explorer stays mounted and loses focus without an event, so it doesn't reset
  // `clipboardTarget`.
  const explorerShown = () =>
    mobileViewport()
      ? mobileSidebarPaneId() === 'explorer'
      : desktopSidebarPaneId() === 'explorer' || desktopSecondaryPaneId() === 'explorer'
  /** The agent is created later and adds its commands then. */
  const [agentCommands, setAgentCommands] = createSignal<IdeAction[]>([], { ownedWrite: true })
  const { ideActions, actionContext } = useIdeAppActions({
    agentActions: agentCommands,
    clipboardTarget: () => (explorerShown() ? clipboardTarget() : null),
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
    newFile: options.newFile,
    findInFiles: () => options.focusSearch(selectionSearchSeed()),
    exportPackAction,
    developmentExportAction: projectCommands.developmentExportAction,
    openExportDialog: projectCommands.openExportDialog,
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
    exportProfileAction: projectCommands.exportProfileAction,
    buildProfiles: projectCommands.buildProfiles,
    buildDownloads: buildMethod.exports,
    templateWorlds: worlds.targets,
    worldDiscovery: worlds.status,
    exportTemplateAction,
    exportWorldAction,
    importPackAction,
    refreshProjectContext,
    openFeatureStudio: kind => featureStudio.open({ kind }),
    openSettings: dialogs.openSettings,
    openAbout: () => dialogs.setAboutOpen(true),
    minecraftSync,
    startGuidedTour: dialogs.startGuidedTour
  })
  return {
    ideActions,
    actionContext,
    setClipboardTarget: (target: SidebarClipboardTarget | null) => setClipboardTarget(() => target),
    setAgentCommands
  }
}

export function connectAgent(
  options: ActionSources & {
    ready(): boolean
    sidebarHost: SidebarHost
    languageService: ReturnType<typeof useLanguageService>
    previewServices: ReturnType<typeof useIdePreviewServices>
    setAgentCommands: ReturnType<typeof createActions>['setAgentCommands']
  }
) {
  const {
    project: { workspace, documents },
    layout: { panels },
    projectCommands,
    targets: { draftTests },
    featureStudio,
    sidebarHost,
    languageService,
    previewServices
  } = options
  const { agent, actions: threadActions } = useIdeAgent({
    ready: options.ready,
    currentProject: workspace.currentProject,
    sidebarHost,
    workspace: {
      captureOperation: ownsRequest =>
        captureProjectOperation(workspace.currentProject, documents, ownsRequest),
      documents,
      sidebarHost,
      languageService,
      listProjectFiles: opened => previewServices.listProjectFilesCached(opened),
      findProjectMatches: projectCommands.findProjectMatches,
      featurePlanner: featureStudio.planner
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
  createEffect(threadActions, actions => void options.setAgentCommands(actions))
  return agent
}
