import { createMemo, createSignal } from '@solidjs/signals'
import { useToast } from '~/composables/useToast'
import { useEditorPrefs } from '~/composables/useEditorPrefs'
import { useIdePrefs } from '~/composables/useIdePrefs'
import { useIdeGitStatus } from '~/composables/useIdeGitStatus'
import { useIdeExtensions } from '~/composables/useIdeExtensions'
import { useIdeFileOpeners } from '~/composables/useIdeFileOpeners'
import { useIdePreviewServices } from '~/composables/useIdePreviewServices'
import { useIdeFileMutations } from '~/composables/useIdeFileMutations'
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
import { createBuild, createBuildTargets, createExportDialog } from './build'
import { createCreation } from './creation'
import { connectDesktop } from './desktop'
import { createFeatureTabs, createSavedGroups, createProjectCommands } from './documents'
import { createEditor, createEditorServices, provideEditorPreviews } from './editor'
import { createFeatures } from './features'
import {
  createExtensionFiles,
  createFileCommands,
  createFileIntake,
  trackFiles,
  watchGit
} from './files'
import {
  connectLanguage,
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
 * Creates all parts synchronously. Callbacks may use parts that are created further down, so they
 * must not run during creation.
 */
export function createSession() {
  const toast = useToast()
  const editorPrefs = useEditorPrefs()
  const idePrefs = useIdePrefs()
  const persistentStorage = browserStorage()
  const project = createProject(persistentStorage, {
    withDirtyGuard: (...args) => guard.withDirtyGuard(...args),
    confirmReplace: () => guard.confirmReplace()
  })
  const { documents, openedFiles, initialProjectId, workspace } = project
  const extensions = useIdeExtensions({
    project: workspace.project,
    currentProject: workspace.currentProject
  })
  const layout = createLayout(workspace, idePrefs, persistentStorage)
  const { panels, gitStatusPanelVisible, updateMobileViewport } = layout
  const git = useIdeGitStatus({ project: workspace.project, panelVisible: gitStatusPanelVisible })
  const { gitStatus, refreshGitStatusQuietly } = git
  const languageService = connectLanguage(project, {
    onOutsideChanges: changes => onOutsideChanges(changes),
    openFileLocation: (...args) => fileOpeners.openFileLocation(...args),
    captureFileChangeNotifications: operation =>
      publisher.captureFileChangeNotifications(operation),
    rename: input => applyExplorerMutation(input)
  })
  const previewServices = useIdePreviewServices({
    workspace,
    documents,
    languageService,
    refreshGitStatus: refreshGitStatusQuietly,
    // `build` is created further down. Editors only create files after that.
    scheduleWatchBuild: path => build.scheduleWatchBuild(path),
    packRoots: () => packRoots(),
    settleEdits: () => persistence.flushOverlays(),
    removeFile: (path, discarded) => applyExplorerMutation({ kind: 'delete', path, discarded }),
    projectNamespace: () => projectCommands.projectNamespace(),
    fileCreated: () => refreshExplorer()
  })
  const { publisher, requestFeatureGroup } = previewServices
  const services = createEditorServices({
    project,
    previewServices,
    languageService,
    refreshGitStatusQuietly,
    importExternalFile: path =>
      isOpenedFilePath(path) ? fileIntake.importOpened(path) : vanillaResources.importFile(path),
    requestSetup: payload => creation.textureSetup.show(payload),
    withDirtyGuard: (...args) => guard.withDirtyGuard(...args),
    onGitWorktreeChanged: () => files.onGitWorktreeChanged(),
    openSource: path => fileOpeners.openExplorerFileAsText(path, { preview: false })
  })
  const { modelPreviewContext, imageEditContext, openedFileServices } = services
  const panelLayout = createPanelLayout(workspace, panels)
  const { bottomPanel, openConsole, showServerPanel, openSidebarPane, showLanguageServerLog } =
    panelLayout
  const [editor, setEditor] = createSignal<EditorCommands | null>(null)
  const debugging = createDebugger({
    project,
    previewServices,
    bottomPanel,
    openProblem: (path, line, column) => files.openProblem(path, line, column),
    ensureDevelopmentProfile: () => targets.ensureDevelopmentProfile(),
    build: () => build
  })
  const { scriptDebugger } = debugging
  const fileOpeners = useIdeFileOpeners({
    workspace,
    openedFiles,
    documents,
    panels,
    languageService,
    modelPreviewContext,
    textureContext: imageEditContext,
    requestFeatureGroup,
    editor,
    structureRoot: () => packRoots().behaviorPack ?? 'BP',
    savedGroups: {
      enabled: () => preferenceSnapshot().openSavedGroupForFile,
      openForFile: (path, isCurrent) => savedTabGroups.openForFile(path, isCurrent)
    }
  })
  const files = createFileCommands({
    project,
    fileOpeners,
    panels,
    toast,
    scheduleWatchBuild: () => build.scheduleWatchBuild()
  })
  const { openExplorerFile } = fileOpeners
  const dialogs = createLayoutDialogs()
  const status = trackFiles(project)
  const { activeFilePath, dirtyCount, hasEditor, shownLooseFiles, refreshExplorer } = status
  const hasProject = workspace.hasProject
  const sidebarLayout = createSidebarLayout(layout, panelLayout, hasProject, id => {
    sidebarHostApi.requestFocus(id)
  })
  const startupSettled = startupGate(languageService.diagnosticsSettled)
  const worlds = createWorldDiscovery({
    workspace,
    documents,
    allowed: () => startupSettled() || panels.isPaneVisible('worlds')
  })
  watchGit(workspace, panels, startupSettled, refreshGitStatusQuietly)
  const guard = createProjectGuard({
    project: workspace.project,
    documents,
    editor,
    dirtyCount,
    recovery: () => recovery,
    toast
  })
  const { withDirtyGuard, saveAll } = guard
  const engine = createBuild({
    workspace,
    documents,
    configuration: profile => targets.configuration(profile),
    exportBusy: () => projectCommands.exportBusy()
  })
  const { build } = engine
  const lint = createLint({
    project,
    dirtyCount,
    toast,
    files,
    create: path => applyExplorerMutation({ kind: 'create', path, content: '', mode: 'ensure' }),
    showProblems: panelLayout.showProblems
  })
  debugging.watchBuild(build)
  const terminal = useTerminalSessions({
    project: workspace.project,
    currentProject: workspace.currentProject,
    subscribeProjectChange: workspace.subscribeProjectChange
  })
  const projectCommands = createProjectCommands(
    {
      workspace,
      documents,
      languageService,
      editor,
      toast,
      activeFilePath,
      openExplorerFile,
      commandBarOpen: dialogs.commandBarOpen
    },
    engine,
    previewServices
  )
  const projectFileList = (): Promise<string[]> | string[] => {
    const opened = workspace.project()
    return opened ? previewServices.listProjectFilesCached(opened) : []
  }
  const contentLog = createContentLog(workspace, bottomPanel, startupSettled, projectFileList)
  const targets = createBuildTargets({
    engine,
    workspace,
    documents,
    idePrefs,
    projectCommands,
    persistentStorage,
    scriptDebugger,
    toast,
    serverEnabled: () =>
      startupSettled() || (bottomPanel.open() && bottomPanel.activeTab() === 'server'),
    markBuild: contentLog.markBuild,
    saveAll,
    openConsole,
    showServerPanel
  })
  const { bdsServer, minecraftSync, deviceLink, liveReload, buildMethod, selectProfile } = targets
  const projectDiagnostics = createDiagnostics(workspace, languageService, build, contentLog, lint)
  const { packRoots, resolveProjectFileIcon } = projectCommands
  const featureTabs = createFeatureTabs({
    project,
    languageService,
    previewServices,
    build,
    projectCommands,
    fileOpeners,
    showEditor: () => panels.showPanel('editor'),
    toast
  })
  const savedTabGroups = createSavedGroups({
    workspace,
    documents,
    syncMode: idePrefs.savedTabGroupSync,
    refreshGitStatus: refreshGitStatusQuietly
  })
  provideEditorPreviews(workspace, git, projectCommands)
  const worldFolders = createWorldFolders({ workspace, documents, toast })
  const { projectDocuments, restorePhase, config } = restoreProject({
    project,
    projectCommands,
    publisher,
    external: openedFileServices,
    editor,
    toast,
    refreshExplorer
  })
  const { persistence, recovery, activation: initialRestore } = projectDocuments
  targets.watchSaves()
  watchProject({ workspace, panels, persistentStorage, toast, git, status })
  const language = reportLanguage(languageService, toast, showLanguageServerLog)
  reportBuilds(build, toast)
  const library = createLibrary({
    workspace,
    panels,
    openSidebarPane,
    withDirtyGuard,
    assetChanges: previewServices.assetChanges
  })
  const { featureStudio, vanillaImport, vanillaResources, onOutsideChanges } = createFeatures({
    project,
    previewServices,
    projectCommands,
    languageService,
    fileOpeners,
    toast,
    refreshExplorer,
    reveal: path => sidebarHostApi.host.revealInExplorer(path),
    showEditor: () => panels.showPanel('editor')
  })
  const fileIntake = createFileIntake({
    project,
    fileOpeners,
    projectCommands,
    previewServices,
    toast,
    initialWorkspaceReady: initialRestore.ready,
    withDirtyGuard,
    refreshGitStatusQuietly,
    refreshExplorer
  })
  const sources = { project, layout, projectCommands, targets, featureStudio }
  const actions = createActions({
    ...sources,
    panelLayout,
    sidebarLayout,
    dialogs,
    library,
    worlds,
    debugging,
    status,
    fileIntake,
    editor,
    toast,
    withDirtyGuard,
    navigation: fileOpeners.navigation,
    restartLanguageServer: language.restartLanguageServer,
    lint: lint.commands,
    newFile: () => sidebarHostApi.requestCreate('file'),
    focusSearch: seed => sidebarHostApi.focusSearch({ seed })
  })
  const { ideActions, actionContext } = actions
  const shortcuts = createShortcuts({
    ideActions,
    navigation: fileOpeners.navigation,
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
  const libraryVisible = createMemo(
    () => !initialRestore.pending() && (!hasEditor() || panels.activePanel() === 'library')
  )
  const navigation = createNavigation({
    layout,
    panelLayout,
    ideActions,
    actionContext,
    gitStatus,
    dirtyCount,
    hasEditor,
    shownLooseFiles
  })
  const { applyExplorerMutation, applyUserMutation } = useIdeFileMutations({
    workspace,
    documents,
    publisher,
    updateFileReferences: languageService.updateFileReferences,
    toast
  })
  const creation = createCreation({
    project,
    projectCommands,
    worldFolders,
    editProjectConfig: config.editProjectConfig,
    publisher,
    fileOpeners,
    toast,
    refreshExplorer,
    refreshServer: bdsServer.refreshDetails
  })
  const extensionProjectFiles = createExtensionFiles({
    project,
    icon: resolveProjectFileIcon,
    publisher,
    files,
    fileOpeners,
    remove: (path, isCurrent) => applyExplorerMutation({ kind: 'delete', path, isCurrent }),
    imported: refreshExplorer
  })
  const sidebarHostApi = createSidebar({
    project,
    status,
    layout,
    panelLayout,
    languageService,
    previewServices,
    projectCommands,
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
    listProjectFiles: projectFileList,
    setClipboardTarget: actions.setClipboardTarget,
    revealPathInEditor: (path, line, column) => editor()?.revealPath(path, line, column),
    requestClose: payloads => persistence.onRequestCloseMany(payloads),
    applyMutation: applyUserMutation
  })
  const agent = connectAgent({
    ...sources,
    ready: () => hasProject() && !initialRestore.pending(),
    sidebarHost: sidebarHostApi.host,
    languageService,
    previewServices,
    setAgentCommands: actions.setAgentCommands
  })
  const output = createOutputPanel({
    workspace,
    targets,
    build,
    projectCommands,
    fileOpeners,
    sidebarHostApi,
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

  return {
    project,
    guard,
    persistence,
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
    files: { intake: fileIntake, conflicts: openedFileServices.conflicts },
    shell: {
      panels,
      extensions,
      ideActions,
      actionContext,
      withDirtyGuard,
      minecraftSync,
      selectProfile,
      initialProjectId,
      hasProject,
      hasEditor,
      dirtyCount,
      restorePhase,
      buildProfiles: projectCommands.buildProfiles,
      indentSpaces: projectCommands.indentSpaces,
      ...config,
      packIds: () => Object.keys(packRoots()),
      openLicenses: files.openLicenses,
      dialogs
    },
    library: { ...library, recovery, visible: libraryVisible },
    sidebar: { savedGroups: savedTabGroups, host: sidebarHostApi.host },
    setEditor,
    editor: createEditor({
      project,
      editorPrefs,
      idePrefs,
      extensions,
      services,
      previewServices,
      projectCommands,
      projectDocuments,
      languageService,
      fileOpeners,
      files,
      vanillaResources,
      extensionProjectFiles,
      projectFileList,
      revealPath: sidebarHostApi.host.revealInExplorer
    }),
    runtime: services.runtime,
    command: commandSources(dialogs, projectCommands, featureTabs, openExplorerFile),
    featureStudio: featureStudio.pane,
    creation,
    deviceLink,
    liveReload,
    buildMethod,
    exportDialog: createExportDialog(workspace, projectCommands, worlds)
  }
}
