import type { EditorDefinition } from '~/workbench/editor/defineEditor'
import { useToast } from '~/shell/notifications/useToast'
import { useEditorPrefs } from '~/settings/useEditorPrefs'
import { useAppPrefs } from '~/settings/useAppPrefs'
import { useExtensions } from '~/extensions/useExtensions'
import { useLanguageService } from '~/language/useLanguageService'
import { browserStorage } from '~/shared/persistentStorage'
import { createFileWorkspace } from '~/files/fileWorkspace'
import { createLibrary } from '~/project/library/createLibrary'
import { createProject } from './project'
import { createLayout, createNavigation } from './layout'
import { createActions, connectAgent } from './actions'
import { createBuilds, createExportDialog } from '~/builds/projectBuild'
import { connectDesktop } from './desktop'
import { createEditor } from './editor'
import { createFeatures } from './features'
import { startupGate } from '~/language/projectDiagnostics'
import { createProjectTools } from './output'
import { createSidebar } from './sidebar'
import { createWorldDiscovery } from '~/minecraft/worlds/worldDiscovery'

export type Session = ReturnType<typeof createSession>

export function createSession(definitions: readonly EditorDefinition[]) {
  const toast = useToast()
  const editorPrefs = useEditorPrefs()
  const appPrefs = useAppPrefs()
  const persistentStorage = browserStorage()

  // The open project and what shows on screen
  const project = createProject(persistentStorage, definitions)
  const { initialProjectId, workspace, config, configEditor } = project
  const hasProject = workspace.hasProject
  const extensions = useExtensions(workspace)
  const layout = createLayout(workspace, appPrefs, persistentStorage)
  const { panels, updateMobileViewport } = layout
  const { panelLayout, requests: sidebarRequests, dialogs } = layout
  const { bottomPanel } = panelLayout
  // Connections to the language server and the builds
  const languageService = useLanguageService(workspace)
  const startupSettled = startupGate(languageService.diagnosticsSettled)
  const worlds = createWorldDiscovery(
    project,
    () => startupSettled() || panels.isPaneVisible('worlds')
  )
  const builds = createBuilds({
    project,
    appPrefs,
    persistentStorage,
    toast,
    enabled: () => startupSettled() || (bottomPanel.open() && bottomPanel.activeTab() === 'server')
  })
  const services = { languageService, startupSettled, appPrefs, toast }
  const access = createFileWorkspace(project, layout, builds.build, {
    ...services,
    editorPrefs,
    persistentStorage
  })
  const { git, status, projectDocuments, fileIntake, files, setEditor, activation } = access
  const { dirtyCount, hasEditor } = status
  const { closing } = projectDocuments
  const tools = createProjectTools(project, layout, access, builds, services)
  const { projectExport } = builds
  const {
    targets,
    diagnostics: { projectDiagnostics },
    output
  } = tools

  // Creating and importing content
  const library = createLibrary(layout, access)
  const features = createFeatures(project, access, layout, {
    languageService,
    toast,
    refreshServer: builds.server.bdsServer.refreshDetails
  })
  const { featureStudio, creation } = features
  const editors = createEditor(project, access, features, {
    editorPrefs,
    extensions,
    languageService,
    revealPath: sidebarRequests.revealInExplorer
  })
  const sidebar = createSidebar(project, layout, access, {
    projectExport,
    ...features.sidebar,
    problems: projectDiagnostics.summary,
    extensionHost: extensions
  })
  const { agent, actions: agentActions } = connectAgent(project, access, {
    panels,
    draftTests: targets.draftTests,
    featureStudio,
    sidebarHost: sidebar.host
  })
  const { appActions, actionContext, shortcuts, command } = createActions(
    project,
    layout,
    access,
    { ...tools, builds, worlds },
    { library, features, toast, agentActions }
  )
  connectDesktop({
    workspace,
    closing,
    git,
    disconnect: languageService.disconnect,
    toast,
    shortcuts,
    refreshWorlds: worlds.refresh,
    updateMobileViewport
  })
  const navigation = createNavigation({
    layout,
    appActions,
    actionContext,
    gitStatus: git.gitStatus,
    status
  })
  const exportDialog = createExportDialog(workspace, projectExport, config, worlds)

  return {
    folderSetup: project.folderSetup,
    closing,
    pendingChord: shortcuts.pending,
    onAppMenuOpen: worlds.onAppMenuOpen,
    layout,
    status,
    gitStatus: git.gitStatus,
    problemCounts: projectDiagnostics.counts,
    navigation,
    output,
    agent,
    files: {
      intake: fileIntake,
      conflicts: project.fileConflicts,
      openedFiles: project.openedFiles
    },
    shell: {
      panels,
      extensions,
      appActions,
      actionContext,
      minecraftSync: targets.minecraftSync,
      selectProfile: builds.profile.selectProfile,
      initialProjectId,
      hasProject,
      hasEditor,
      dirtyCount,
      restorePhase: activation.restorePhase,
      buildProfiles: config.buildProfiles,
      indentSpaces: config.indentSpaces,
      ...configEditor,
      packIds: () => Object.keys(config.packRoots()),
      openLicenses: files.openLicenses,
      dialogs
    },
    library,
    sidebar,
    setEditor,
    editor: editors,
    command,
    featureStudio: featureStudio.pane,
    creation,
    deviceLink: targets.deviceLink,
    liveReload: targets.liveReload,
    buildMethod: targets.buildMethod,
    exportDialog
  }
}
