import type { FileWorkspace } from '~/files/fileWorkspace'
import { createShortcuts } from './shortcuts'
import { createMemo, untrack } from '@solidjs/signals'
import { scriptDebugging } from '#host/debugger'
import { useIdeAppActions, type IdeAppActionsOptions } from '~/shell/actions/useIdeAppActions'
import type { SidebarHost } from '~/shell/sidebar/sidebarHost'
import { agentToolkits } from '~/features/featureComposition'
import { useIdeAgent } from '~/workbench/agent/useIdeAgent'
import { updatePreference } from '~/settings/idePreferences'
import type { createLibrary } from '~/project/library/createLibrary'
import type { ProjectServices, ProjectScope } from './project'
import type { Layout } from './layout'
import type { createWorldDiscovery } from '~/minecraft/worlds/worldDiscovery'
import type { Builds, BuildTargets } from '~/builds/projectBuild'
import type { ProjectTools } from './output'
import type { Features } from './features'

export function createActions(
  project: Pick<ProjectServices, 'workspace' | 'documents' | 'config'>,
  layout: Pick<Layout, 'panels' | 'panelLayout' | 'sidebarLayout' | 'dialogs' | 'requests'>,
  access: Pick<
    FileWorkspace,
    | 'status'
    | 'commandBar'
    | 'editorFiles'
    | 'editor'
    | 'fileOpeners'
    | 'fileIntake'
    | 'projectDocuments'
  >,
  tools: Pick<ProjectTools, 'targets' | 'debugging' | 'diagnostics'> & {
    builds: Pick<Builds, 'server' | 'profile' | 'projectExport'>
    worlds: ReturnType<typeof createWorldDiscovery>
  },
  options: {
    library: Pick<ReturnType<typeof createLibrary>, 'openRecent' | 'openProjectCreation'>
    features: Pick<Features, 'featureStudio' | 'featureTabs'>
    toast: IdeAppActionsOptions['file']['toast']
    agentActions: IdeAppActionsOptions['agentActions']
  }
) {
  const { workspace, documents, config } = project
  const { panels, panelLayout, sidebarLayout, dialogs, requests } = layout
  const {
    fileIntake,
    fileOpeners,
    editorFiles,
    projectDocuments: { closing }
  } = access
  const { builds, targets, worlds, debugging, diagnostics } = tools
  const { projectExport } = builds
  const {
    library,
    features: { featureStudio, featureTabs },
    toast
  } = options
  const editor = createMemo(() => ({ ...editorFiles, ...access.editor() }))
  const { hasEditor, activeFilePath, dirtyCount } = access.status
  const { scriptDebugger, showDebugger } = debugging
  const { toggleConsole, showLibrary, openConsole, showLanguageServerLog, showProblems } =
    panelLayout
  const { openCommandBar, openProfileSettings, openServerSettings } = dialogs
  const { focusOrToggleSidebarPane } = sidebarLayout
  const { bdsServer } = builds.server
  const { selectProfile } = builds.profile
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
  const actions = useIdeAppActions({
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
      findInFiles: () => requests.focusSearch({ seed: selectionSearchSeed() })
    },
    file: {
      ...active,
      workspace,
      openRecentProject: library.openRecent,
      showLibrary,
      openFiles: () => fileIntake.pick(),
      importFiles: () => fileIntake.pickImport(),
      revertActive: closing.revertActive,
      openProjectCreation: library.openProjectCreation,
      newFile: () => requests.requestCreate('file'),
      refreshProjectContext: config.refreshProjectContext,
      openFeatureStudio: kind => featureStudio.open({ kind }),
      openSettings: dialogs.openSettings
    },
    view: {
      editor,
      hasEditor,
      navigation: fileOpeners.navigation,
      toggleSidebarPane: focusOrToggleSidebarPane,
      isSidebarPaneActive: panels.isPaneVisible,
      toggleSidebarRegion: panelLayout.toggleSidebarRegion,
      toggleConsole,
      openCommandBar,
      restartLanguageServer: diagnostics.restartLanguageServer,
      showLanguageServerLog,
      showProblems
    },
    build: {
      ...targetsForBuild,
      workspace,
      openConsole,
      build: userBuild,
      lint: diagnostics.lint.commands,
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
  const shortcuts = createShortcuts({
    ideActions: actions.ideActions,
    navigation: fileOpeners.navigation,
    focusedGroupId: documents.focusedGroupId
  })
  const { featureTabProject, explorerFeatureGroups } = featureTabs
  const command = {
    open: dialogs.commandBarOpen,
    mode: dialogs.commandBarMode,
    setOpen: dialogs.setCommandBarOpen,
    setMode: dialogs.setCommandBarMode,
    features: featureTabProject,
    search: access.commandBar,
    openFeatureGroup: (key: string, path: string) => explorerFeatureGroups.open(path, key),
    resolveProjectFileIcon: config.resolveProjectFileIcon,
    openFile: fileOpeners.openExplorerFile
  }
  return { ...actions, shortcuts, command }
}

export function connectAgent(
  { workspace, documents, lifetime }: ProjectScope,
  {
    projectSearch,
    projectFiles,
    projectDocuments,
    previewServices
  }: Pick<FileWorkspace, 'projectSearch' | 'projectFiles' | 'projectDocuments' | 'previewServices'>,
  {
    panels,
    draftTests,
    featureStudio,
    sidebarHost
  }: {
    panels: Layout['panels']
    draftTests: BuildTargets['draftTests']
    featureStudio: Pick<Features['featureStudio'], 'planner'>
    sidebarHost: SidebarHost
  }
) {
  return useIdeAgent({
    ready: () => workspace.hasProject() && !projectDocuments.activation.pending(),
    projectNow: workspace.projectNow,
    sidebarHost,
    workspace: {
      captureOperation: lifetime.capture,
      documents,
      sidebarHost,
      queries: previewServices.queries,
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
