import { onSettled, untrack } from '@solidjs/signals'
import { preferenceSnapshot } from '~/settings/preferences'
import type { EditorDefinition } from '~/workbench/editor/defineEditor'
import { useToast } from '~/shell/notifications/useToast'
import { useEditorPrefs } from '~/settings/useEditorPrefs'
import { useAppPrefs } from '~/settings/useAppPrefs'
import { createExtensions } from './extensions'
import { useLanguageService } from '~/language/useLanguageService'
import { browserStorage } from '~/shared/persistentStorage'
import { useProjectSearch } from '~/workbench/search/useProjectSearch'
import { createQuickOpen } from './documents'
import { createEditorCommands } from '~/workbench/editor/editorCommands'
import { trackFiles, createGit } from './files'
import { createFileWorkspace, activateWorkspace } from './fileWorkspace'
import { createLibrary } from '~/project/library/createLibrary'
import { createProject, watchProject } from './project'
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
  const layout = createLayout(workspace, appPrefs, persistentStorage)
  const { panels, panelLayout, requests: sidebarRequests, dialogs } = layout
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

  const { documents, lifetime } = project
  const status = trackFiles(project)
  const { activeFilePath, dirtyCount, hasEditor } = status
  const git = createGit(workspace, layout, startupSettled)
  const editorGroups = createEditorCommands(documents)
  const services = { languageService, toast, refreshGitStatus: git.refreshGitStatusQuietly }
  const showEditor = () => panels.showPanel('editor')
  const access = createFileWorkspace(project, builds.build, {
    ...services,
    appPrefs,
    editorPrefs,
    editor: editorGroups.commands,
    showEditor
  })
  const { projectDocuments, files, fileOpeners, previewServices, projectFiles } = access
  const active = activateWorkspace(project, access, services)
  const { activation, fileIntake, restartLanguageServer } = active
  const { closing } = projectDocuments
  const { command, featureGroups } = createQuickOpen({
    project,
    previewServices,
    fileOpeners,
    dialogs,
    activeFilePath,
    revealPath: editorGroups.commands.revealPath,
    listProjectFiles: projectFiles.list,
    showEditor,
    toast
  })
  const projectSearch = useProjectSearch({ lifetime, documents, toast })
  watchProject({ workspace, panels, persistentStorage, toast, git, status })
  const extensions = createExtensions({
    project,
    languageService,
    projectFiles,
    build: builds.build,
    toast,
    restoring: activation.pending,
    editProjectConfig: configEditor.editProjectConfig,
    deleteFolder: path => access.mutations.applyExplorerMutation({ kind: 'delete', path })
  })
  const tools = createProjectTools(project, layout, access, builds, {
    languageService,
    startupSettled,
    appPrefs,
    toast,
    restartLanguageServer
  })
  const { projectExport } = builds
  const {
    targets,
    diagnostics: { projectDiagnostics },
    output
  } = tools

  // Creating and importing content
  const library = createLibrary({
    workspace: active.workspace,
    recovery: projectDocuments.recovery,
    assetChanges: projectFiles.assetChanges,
    visible: () => !activation.pending() && (!hasEditor() || panels.activePanel() === 'library'),
    showLibrary: panelLayout.showLibrary,
    showCurrentProject: panelLayout.showCurrentProject
  })
  const features = createFeatures(project, access, layout, {
    languageService,
    toast,
    refreshServer: builds.server.bdsServer.refreshDetails
  })
  const { featureStudio, creation } = features
  const editors = createEditor(project, access, features, {
    editorPrefs,
    git,
    fileIntake,
    themes: extensions.installed,
    languageService,
    revealPath: sidebarRequests.revealInExplorer
  })
  const sidebar = createSidebar(project, layout, access, {
    projectExport,
    git,
    activeFilePath,
    fileIntake,
    projectSearch,
    revealPath: editorGroups.commands.revealPath,
    featureGroups,
    ...features.sidebar,
    problems: projectDiagnostics.summary,
    extensions
  })
  const { agent, actions: agentActions } = connectAgent(project, access, {
    panels,
    findProjectMatches: projectSearch.findProjectMatches,
    pending: activation.pending,
    draftTests: targets.draftTests,
    featureStudio,
    sidebarHost: sidebar.host
  })
  const { appActions, actionContext, shortcuts } = createActions(
    project,
    layout,
    access,
    { ...tools, builds, worlds },
    { library, featureStudio, toast, agentActions, active, status, editorGroups }
  )
  onSettled(() => {
    // Moving focus within the window must not interrupt typing with formatting.
    const saveOnBlur = () => {
      if (preferenceSnapshot().autoSave === 'focusChange') void closing.saveAllDirty()
    }
    window.addEventListener('blur', saveOnBlur)
    window.addEventListener('focus', worlds.refresh)
    return () => {
      window.removeEventListener('blur', saveOnBlur)
      window.removeEventListener('focus', worlds.refresh)
    }
  })
  if (untrack(workspace.runtimeKind) === 'tauri') {
    connectDesktop({
      clear: workspace.clear,
      closing,
      disconnect: languageService.disconnect,
      toast,
      runMenuAction: shortcuts.runMenuAction
    })
  }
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
    extensions,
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
      themes: extensions.installed,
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
    editorGroups,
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
