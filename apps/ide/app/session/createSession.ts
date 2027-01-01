import { createMemo, createSignal } from '@solidjs/signals'
import { useToast } from '~/shell/notifications/useToast'
import { useEditorPrefs } from '~/settings/useEditorPrefs'
import { useIdePrefs } from '~/settings/useIdePrefs'
import { useIdeGitStatus } from '~/workbench/sourceControl/useIdeGitStatus'
import { useIdeExtensions } from '~/extensions/useIdeExtensions'
import { useProjectConfig } from '~/project/useProjectConfig'
import { useProjectFiles } from '~/files/useProjectFiles'
import { useIdePreviewServices } from '~/files/useIdePreviewServices'
import { useIdeFileMutations } from '~/files/useIdeFileMutations'
import { useLanguageService } from '~/language/useLanguageService'
import { useSidebarRequests } from '~/shell/sidebar/useSidebarRequests'
import { useTerminalSessions } from '~/workbench/terminal/useTerminalSessions'
import { useProjectSearch } from '~/workbench/search/useProjectSearch'
import { useCommandBarSearch } from '~/shell/commandBar/useCommandBarSearch'
import type { EditorCommands } from '~/workbench/editor/useSalpEditorWorkspace'
import { browserStorage } from '~/shared/persistentStorage'
import { isOpenedFilePath } from '~/files/openedFiles'
import { createProject, createLibrary, restoreProject, watchProject } from './project'
import {
  createLayout,
  createLayoutDialogs,
  createNavigation,
  createPanelLayout,
  createSidebarLayout
} from './layout'
import { createActions, connectAgent, commandSources } from './actions'
import { createBuilds, createBuildTargets, createExportDialog, createProjectExport } from './build'
import { createCreation } from './creation'
import { connectDesktop } from './desktop'
import { createFeatureTabs, createSavedGroups } from './documents'
import { createEditor, createEditorServices, provideEditorPreviews } from './editor'
import { createFeatures } from './features'
import {
  createExtensionFiles,
  createFileCommands,
  createFileIntake,
  createFileOpeners,
  trackFiles,
  watchGit
} from './files'
import {
  answerLanguageRequests,
  createContentLog,
  createDiagnostics,
  createLint,
  reportLanguage,
  startupGate
} from './language'
import { createDebugger, createOutputPanel, reportBuilds } from './output'
import { createShortcuts } from './shortcuts'
import { createSidebar } from './sidebar'
import { createWorldDiscovery, createWorldFolders } from './worlds'

export type Session = ReturnType<typeof createSession>

/**
 * Creates the parts of the app in order of what they need. A part only gets parts that exist
 * already. What happens later reaches it through an event of an earlier part, or a handler that it
 * accepts.
 */
export function createSession() {
  const toast = useToast()
  const editorPrefs = useEditorPrefs()
  const idePrefs = useIdePrefs()
  const persistentStorage = browserStorage()

  // The open project and what shows on screen
  const project = createProject(persistentStorage)
  const { documents, openedFiles, initialProjectId, workspace, lifetime } = project
  const hasProject = workspace.hasProject
  const config = useProjectConfig(project)
  const extensions = useIdeExtensions(workspace)
  const layout = createLayout(workspace, idePrefs, persistentStorage)
  const { panels, gitStatusPanelVisible, updateMobileViewport } = layout
  const panelLayout = createPanelLayout(workspace, panels)
  const { bottomPanel, openConsole, showServerPanel, openSidebarPane } = panelLayout
  const sidebarRequests = useSidebarRequests(openSidebarPane)
  const sidebarLayout = createSidebarLayout(layout, panelLayout, hasProject, sidebarRequests)
  const dialogs = createLayoutDialogs()
  const status = trackFiles(project)
  const { activeFilePath, dirtyCount, hasEditor, refreshExplorer } = status
  const [editor, setEditor] = createSignal<EditorCommands | null>(null)
  const git = useIdeGitStatus({
    project: workspace.project,
    projectNow: workspace.projectNow,
    panelVisible: gitStatusPanelVisible
  })
  const { refreshGitStatusQuietly } = git

  // Connections to the language server and the builds
  const languageService = useLanguageService(workspace)
  const startupSettled = startupGate(languageService.diagnosticsSettled)
  const worlds = createWorldDiscovery(
    project,
    () => startupSettled() || panels.isPaneVisible('worlds')
  )
  watchGit(workspace, panels, startupSettled, refreshGitStatusQuietly)
  const builds = createBuilds({
    project,
    config,
    idePrefs,
    persistentStorage,
    toast,
    enabled: () => startupSettled() || (bottomPanel.open() && bottomPanel.activeTab() === 'server')
  })
  const { build } = builds

  // Changes to project files, saving and recovery
  const projectFiles = useProjectFiles({
    project,
    languageService,
    scheduleWatchBuild: build.scheduleWatchBuild,
    refreshGitStatus: refreshGitStatusQuietly
  })
  const { publisher } = projectFiles
  const { applyExplorerMutation, applyUserMutation } = useIdeFileMutations({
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
  const { projectDocuments, restorePhase, configEditor, editorFiles } = restoreProject({
    project,
    config,
    publisher,
    languageService,
    editorPrefs,
    idePrefs,
    toast,
    refreshExplorer
  })
  const { closing, recovery, activation: initialRestore } = projectDocuments
  const { withDirtyGuard, saveAll } = closing

  // Previews, and opening files
  const previewServices = useIdePreviewServices({
    workspace,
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
  const fileOpeners = createFileOpeners({
    project,
    panels,
    config,
    languageService,
    requestFeatureGroup: previewServices.requestFeatureGroup,
    savedTabGroups,
    editor
  })
  const { openExplorerFile, navigation: locations } = fileOpeners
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
    rename: applyExplorerMutation
  })

  // Commands that check, build and export the project
  const debugging = createDebugger({ project, projectFiles, builds, bottomPanel, files })
  const { scriptDebugger } = debugging
  const lint = createLint({
    project,
    dirtyCount,
    toast,
    files,
    create: path => applyExplorerMutation({ kind: 'create', path, content: '', mode: 'ensure' }),
    showProblems: panelLayout.showProblems
  })
  const terminal = useTerminalSessions(workspace)
  const commandBar = useCommandBarSearch({
    lifetime,
    languageService,
    editor,
    commandBarOpen: dialogs.commandBarOpen,
    activeFilePath,
    openExplorerFile,
    listProjectFiles: projectFiles.list
  })
  const projectSearch = useProjectSearch({
    lifetime,
    documents,
    toast,
    markProjectIndexDirty: publisher.markProjectIndexDirty
  })
  const projectExport = createProjectExport(project, builds, {
    buildProfiles: config.buildProfiles,
    toast
  })
  const contentLog = createContentLog(
    workspace,
    bottomPanel,
    startupSettled,
    projectFiles.listShown
  )
  const targets = createBuildTargets({
    project,
    builds,
    idePrefs,
    projectExport,
    config,
    scriptDebugger,
    toast,
    markBuild: contentLog.markBuild,
    saveAll,
    openConsole,
    showServerPanel
  })
  const projectDiagnostics = createDiagnostics(workspace, languageService, build, contentLog, lint)
  watchProject({ workspace, panels, persistentStorage, toast, git, status })
  const language = reportLanguage(languageService, toast, panelLayout.showLanguageServerLog)
  reportBuilds(build, toast)

  // Creating and importing content
  const showEditor = () => panels.showPanel('editor')
  const featureTabs = createFeatureTabs({
    project,
    languageService,
    previewServices,
    projectFiles,
    build,
    commandBar,
    config,
    fileOpeners,
    showEditor,
    toast
  })
  const library = createLibrary({
    workspace,
    panels,
    openSidebarPane,
    withDirtyGuard,
    assetChanges: projectFiles.assetChanges
  })
  const { featureStudio, vanillaImport, vanillaResources } = createFeatures({
    project,
    previewServices,
    projectFiles,
    config,
    languageService,
    fileOpeners,
    toast,
    refreshExplorer,
    reveal: sidebarRequests.revealInExplorer,
    showEditor
  })
  const fileIntake = createFileIntake({
    project,
    fileOpeners,
    config,
    publisher,
    toast,
    initialWorkspaceReady: initialRestore.ready,
    withDirtyGuard,
    refreshGitStatusQuietly,
    refreshExplorer
  })
  const worldFolders = createWorldFolders(project, toast)
  const creation = createCreation({
    project,
    config,
    worldFolders,
    editProjectConfig: configEditor.editProjectConfig,
    publisher,
    fileOpeners,
    toast,
    refreshExplorer,
    refreshServer: builds.server.bdsServer.refreshDetails
  })
  const extensionProjectFiles = createExtensionFiles({
    project,
    icon: config.resolveProjectFileIcon,
    publisher,
    files,
    fileOpeners,
    remove: (path, isCurrent) => applyExplorerMutation({ kind: 'delete', path, isCurrent }),
    imported: refreshExplorer
  })

  // What the user sees: editors, sidebar, agent, menus and the bottom panel
  provideEditorPreviews(workspace, git, config)
  createEditorServices({
    project,
    config,
    projectFiles,
    projectDocuments,
    previewServices,
    languageService,
    refreshGitStatusQuietly,
    deleteFile: (path, discarded) => applyExplorerMutation({ kind: 'delete', path, discarded }),
    fileCreated: refreshExplorer,
    webProjectRoot: files.webProjectRoot,
    importExternalFile: path =>
      isOpenedFilePath(path) ? fileIntake.importOpened(path) : vanillaResources.importFile(path),
    requestSetup: creation.textureSetup.show,
    withDirtyGuard,
    onGitWorktreeChanged: files.onGitWorktreeChanged,
    openSource: path => fileOpeners.openExplorerFileAsText(path, { preview: false })
  })
  const sidebar = createSidebar({
    project,
    requests: sidebarRequests,
    status,
    layout,
    panelLayout,
    languageService,
    previewServices,
    projectFiles,
    projectSearch,
    projectExport,
    config,
    fileOpeners,
    fileIntake,
    files,
    git,
    creation,
    vanillaImport,
    withDirtyGuard,
    withFileGuard: closing.withFileGuard,
    featureGroups: featureTabs.explorerFeatureGroups,
    duplicateFeature: featureStudio.duplicate,
    worldRoots: worldFolders.roots,
    problems: projectDiagnostics.summary,
    extensionHost: extensions,
    setClipboardTarget: sidebarLayout.setClipboardTarget,
    revealPathInEditor: (path, line, column) => editor()?.revealPath(path, line, column),
    requestClose: closing.request,
    applyMutation: applyUserMutation
  })
  const sources = { project, layout, config, targets, featureStudio }
  const { agent, actions: agentActions } = connectAgent({
    ...sources,
    projectSearch,
    ready: () => hasProject() && !initialRestore.pending(),
    sidebarHost: sidebar.host,
    languageService,
    projectFiles
  })
  const { ideActions, actionContext } = createActions({
    ...sources,
    builds,
    projectExport,
    panelLayout,
    sidebarLayout,
    sidebarRequests,
    dialogs,
    library,
    worlds,
    debugging,
    status,
    fileIntake,
    editor: createMemo(() => ({ ...editorFiles, ...editor() })),
    toast,
    withDirtyGuard,
    revertActive: closing.revertActive,
    navigation: locations,
    restartLanguageServer: language.restartLanguageServer,
    lint: lint.commands,
    agentActions
  })
  const shortcuts = createShortcuts({
    ideActions,
    navigation: locations,
    focusedGroupId: documents.focusedGroupId
  })
  connectDesktop({
    project,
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
    panelLayout,
    ideActions,
    actionContext,
    gitStatus: git.gitStatus,
    status
  })
  const output = createOutputPanel({
    workspace,
    builds,
    targets,
    build,
    config,
    fileOpeners,
    sidebarRequests,
    panelLayout,
    scriptDebugger,
    dirtyCount,
    terminal,
    languageService,
    projectDiagnostics,
    contentLog,
    openProblem: files.openProblem,
    openServerSettings: dialogs.openServerSettings,
    applyLintFix: lint.applyLintFix,
    ...language
  })
  const libraryVisible = createMemo(
    () => !initialRestore.pending() && (!hasEditor() || panels.activePanel() === 'library')
  )
  const editors = createEditor({
    project,
    editorPrefs,
    extensions,
    previewServices,
    config,
    projectDocuments,
    languageService,
    fileOpeners,
    files,
    vanillaResources,
    extensionProjectFiles,
    revealPath: sidebarRequests.revealInExplorer
  })
  const command = commandSources(dialogs, commandBar, config, featureTabs, openExplorerFile)
  const exportDialog = createExportDialog(workspace, projectExport, config, worlds)

  return {
    project,
    closing,
    shortcuts,
    worlds,
    layout,
    panelLayout,
    status,
    git,
    projectDiagnostics,
    navigation,
    sidebarLayout,
    output,
    agent,
    files: { intake: fileIntake, conflicts: project.fileConflicts },
    shell: {
      panels,
      extensions,
      ideActions,
      actionContext,
      withDirtyGuard,
      minecraftSync: targets.minecraftSync,
      selectProfile: builds.profile.selectProfile,
      initialProjectId,
      hasProject,
      hasEditor,
      dirtyCount,
      restorePhase,
      buildProfiles: config.buildProfiles,
      indentSpaces: config.indentSpaces,
      ...configEditor,
      packIds: () => Object.keys(config.packRoots()),
      openLicenses: files.openLicenses,
      dialogs
    },
    library: { ...library, recovery, visible: libraryVisible },
    sidebar: { savedGroups: savedTabGroups, ...sidebar },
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
