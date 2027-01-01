import { createMemo, createSignal } from '@solidjs/signals'
import { useToast } from '~/composables/useToast'
import { useEditorPrefs } from '~/composables/useEditorPrefs'
import { useIdePrefs } from '~/composables/useIdePrefs'
import { useIdeGitStatus } from '~/composables/useIdeGitStatus'
import { useIdeExtensions } from '~/composables/useIdeExtensions'
import { useIdeFileOpeners } from '~/composables/useIdeFileOpeners'
import { useProjectConfig } from '~/composables/useProjectConfig'
import { useProjectFiles } from '~/composables/useProjectFiles'
import { useIdePreviewServices } from '~/composables/useIdePreviewServices'
import { useIdeFileMutations } from '~/composables/useIdeFileMutations'
import { useLanguageService } from '~/composables/useLanguageService'
import { useSidebarRequests } from '~/composables/useSidebarRequests'
import { useTerminalSessions } from '~/composables/useTerminalSessions'
import type { EditorCommands } from '~/workbench/editor/useSalpEditorWorkspace'
import { browserStorage } from '~/utils/persistentStorage'
import { isOpenedFilePath } from '~/utils/openedFiles'
import { preferenceSnapshot } from '~/utils/idePreferences'
import {
  createProject,
  createProjectGuard,
  createLibrary,
  restoreProject,
  watchProject
} from './project'
import {
  createLayout,
  createLayoutDialogs,
  createNavigation,
  createPanelLayout,
  createSidebarLayout
} from './layout'
import { createActions, connectAgent, commandSources } from './actions'
import { createBuilds, createBuildTargets, createExportDialog } from './build'
import { createCreation } from './creation'
import { connectDesktop } from './desktop'
import { createFeatureTabs, createSavedGroups, createProjectCommands } from './documents'
import { createEditor, createEditorServices, createPreviews, provideEditorPreviews } from './editor'
import { createFeatures } from './features'
import {
  createExtensionFiles,
  createFileCommands,
  createFileIntake,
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
  const { projectDocuments, restorePhase, configEditor } = restoreProject({
    project,
    config,
    publisher,
    editor,
    toast,
    refreshExplorer
  })
  const { closing, recovery, activation: initialRestore } = projectDocuments
  const guard = createProjectGuard({ workspace, documents, editor, recovery, toast })
  const { withDirtyGuard, saveAll } = guard

  // Previews, and opening files
  const previewServices = useIdePreviewServices({
    workspace,
    lifetime,
    documents,
    languageService,
    files: projectFiles,
    refreshGitStatus: refreshGitStatusQuietly,
    packRoots: config.packRoots,
    settleEdits: projectDocuments.flushOverlays,
    removeFile: (path, discarded) => applyExplorerMutation({ kind: 'delete', path, discarded }),
    projectNamespace: config.projectNamespace,
    fileCreated: refreshExplorer
  })
  const previews = createPreviews(project, previewServices)
  const fileOpeners = useIdeFileOpeners({
    workspace,
    openedFiles,
    documents,
    panels,
    languageService,
    modelPreviewContext: previews.model,
    textureContext: previews.image,
    requestFeatureGroup: previewServices.requestFeatureGroup,
    editor,
    structureRoot: () => config.packRoots().behaviorPack ?? 'BP',
    savedGroups: {
      enabled: () => preferenceSnapshot().openSavedGroupForFile,
      openForFile: savedTabGroups.openForFile
    }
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
  const projectCommands = createProjectCommands(
    project,
    {
      languageService,
      buildProfiles: config.buildProfiles,
      editor,
      toast,
      activeFilePath,
      openExplorerFile,
      commandBarOpen: dialogs.commandBarOpen
    },
    builds,
    projectFiles
  )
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
    projectCommands,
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
    projectCommands,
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
  const services = createEditorServices({
    project,
    previews,
    languageService,
    refreshGitStatusQuietly,
    importExternalFile: path =>
      isOpenedFilePath(path) ? fileIntake.importOpened(path) : vanillaResources.importFile(path),
    requestSetup: creation.textureSetup.show,
    withDirtyGuard,
    onGitWorktreeChanged: files.onGitWorktreeChanged,
    openSource: path => fileOpeners.openExplorerFileAsText(path, { preview: false })
  })
  const sidebarHost = createSidebar({
    project,
    requests: sidebarRequests,
    status,
    layout,
    panelLayout,
    languageService,
    previewServices,
    projectFiles,
    projectCommands,
    config,
    fileOpeners,
    fileIntake,
    files,
    git,
    creation,
    vanillaImport,
    withDirtyGuard,
    withFileGuard: guard.withFileGuard,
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
  const sources = { project, layout, projectCommands, config, targets, featureStudio }
  const { agent, actions: agentActions } = connectAgent({
    ...sources,
    ready: () => hasProject() && !initialRestore.pending(),
    sidebarHost,
    languageService,
    projectFiles
  })
  const { ideActions, actionContext } = createActions({
    ...sources,
    builds,
    panelLayout,
    sidebarLayout,
    sidebarRequests,
    dialogs,
    library,
    worlds,
    debugging,
    status,
    fileIntake,
    editor,
    toast,
    withDirtyGuard,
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
    guard,
    git,
    flushTab: id => editor()?.flushTab(id),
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
  return {
    project,
    guard,
    closing,
    shortcuts,
    worlds,
    layout,
    panelLayout,
    status,
    git,
    projectDiagnostics,
    language,
    navigation,
    sidebarLayout,
    output,
    agent,
    files: { intake: fileIntake, conflicts: project.openedFileAccess.conflicts },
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
    sidebar: { savedGroups: savedTabGroups, host: sidebarHost },
    setEditor,
    editor: createEditor({
      project,
      editorPrefs,
      idePrefs,
      extensions,
      services,
      previewServices,
      config,
      projectDocuments,
      languageService,
      fileOpeners,
      files,
      vanillaResources,
      extensionProjectFiles,
      listFiles: projectFiles.listShown,
      revealPath: sidebarRequests.revealInExplorer
    }),
    runtime: services.runtime,
    command: commandSources(dialogs, projectCommands, config, featureTabs, openExplorerFile),
    featureStudio: featureStudio.pane,
    creation,
    deviceLink: targets.deviceLink,
    liveReload: targets.liveReload,
    buildMethod: targets.buildMethod,
    exportDialog: createExportDialog(workspace, projectCommands, config, worlds)
  }
}
