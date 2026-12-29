import type { SourcePosition } from '~/workbench/editor/editorRegistry'
import type { ContributedFileOpenOptions } from '@salpland/ide-core'
import type { GuidedTourId } from '~/shared/guidedTours'
import type { JigsawPreviewInput } from '@salpland/ide-runtime/protocol'
import { locationMouseNavigation } from '~/utils/locationHistory'
import { preferenceSnapshot, subscribePreferences, updatePreference } from '~/utils/idePreferences'
import { useUnusedFiles } from '~/composables/useUnusedFiles'
import {
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  onSettled,
  runWithOwner,
  setContext,
  untrack
} from '@solidjs/signals'
import { whenSettled } from '~/runtime/settled'
import { useToast } from '~/composables/useToast'
import { createNativeUpdater, provideNativeUpdater } from '~/composables/useNativeUpdate'
import { taskProgress } from '~/shared/taskProgress'
import { useEditorPrefs } from '~/composables/useEditorPrefs'
import { useIdePrefs } from '~/composables/useIdePrefs'
import { createIdeDocuments } from '~/composables/useIdeDocuments'
import { useProjectWorkspace } from '~/composables/useProjectWorkspace'
import { useIdePanels } from '~/composables/useIdePanels'
import { useIdeGitStatus } from '~/composables/useIdeGitStatus'
import { useLanguageService } from '~/composables/useLanguageService'
import { useFolderSetupPrompt } from '~/composables/useFolderSetupPrompt'
import { useDirtyWorkspaceGuard } from '~/composables/useDirtyWorkspaceGuard'
import { useBuildSession } from '~/composables/useBuildSession'
import { useBuildSource } from '~/composables/useBuildSource'
import {
  composeIdeEditorContexts,
  featureThumbnailDrawers,
  featureGenerators
} from '~/features/composeIdeContributions'
import { debuggerPath, provideScriptDebugger } from '~/workbench/debugger/scriptDebugger'
import { scriptDebuggerActions } from '~/workbench/debugger/debuggerActions'
import { IdeDocumentsKey, IdeActivationKey } from '~/workbench/editor/ideInjectionKeys'
import { VoxelClipboardKey } from '~/shared/voxelClipboardModel'

import {
  mobileNavigationItems,
  navigationActionItem,
  sidebarActions,
  sidebarNavigationItems,
  type IdeNavigationItem
} from '~/utils/ideNavigation'
import { FeatureTabProjectKey, useFeatureTabProject } from '~/workbench/editor/featureTabProject'
import { useExplorerFeatureGroups } from '~/workbench/editor/useExplorerFeatureGroups'
import { useVanillaImport } from '~/composables/useVanillaImport'
import { createExtensionTabs } from '../extensions/uiExtensionTabs'
import { useExtensionProjectFiles } from '~/composables/useExtensionProjectFiles'
import { useVanillaResources } from '~/composables/useVanillaResources'
import { SavedTabGroupsKey, useSavedTabGroups } from '~/workbench/editor/useSavedTabGroups'
import { projectSavedTabGroupIo } from '~/workbench/editor/projectSavedTabGroups'
import { viewMatchesEditor } from '~/workbench/editor/featureViewMembership'
import { prepareSavedTabView, openTabGroupView } from '~/workbench/editor/savedTabViews'
import { sameDocumentPath } from '~/workbench/editor/documentIdentity'
import type { FooterHint } from '~/workbench/panels/footerHints'
import { captureProjectOperation, StaleProjectOperation } from '~/utils/projectOperation'
import { createLocalCi } from '~/composables/localCi'
import { createProjectLintPlanApplier } from '~/composables/projectLintOperations'
import { createProjectDocumentLifetime } from '~/utils/projectDocumentLifetime'
import { useFeatureStudioWiring } from '~/features/featureStudio/featureStudioWiring'
import { decodeImageBytes, imageDataToPngBytes } from '~/shared/image/imageCodec'
import { createFeatureThumbnails } from '~/shared/preview/featureThumbnails'
import { appThumbnailStore } from '~/shared/preview/thumbnailStore'
import { previewRelease } from '~/shared/preview/layeredFiles'
import { createProjectLanguageOperations } from '~/composables/projectLanguageOperations'
import { useIdeFileMutations } from '~/composables/useIdeFileMutations'
import { createNativeCloseHandler } from '~/utils/nativeClose'
import { createOpenedFileStore, isOpenedFilePath } from '~/utils/openedFiles'
import { useOpenedFileServices } from '~/composables/useOpenedFileServices'
import { useIdeFileIntake } from '~/composables/useIdeFileIntake'
import {
  exportProject,
  openMcstructureSession,
  parseJsonc,
  parseMcstructure,
  parseIdeProjectConfig
} from '@salpland/ide-runtime/browser'
import { resolveWebProjectDirectoryHandle } from '@salpland/ide-runtime/browser/hub'
import { isPageUnloading } from '@salpland/ide-runtime/lifecycle'
import { writeClipboardText } from '@salpland/ui'
import {
  configuredWorldDirectories,
  DEFAULT_WORLD_DIRECTORY,
  listConfiguredWorlds,
  type GitDiff,
  openExternalUri,
  type WorldEntry,
  requestFeatureView
} from '@salpland/ide-runtime/browser/shell'

import {
  IDE_SIDEBAR_REGION_STORAGE_IDS,
  canOpenSidebarPane,
  isSidebarPaneId,
  type SidebarPaneId
} from '../utils/sidebarPanes'
import type { ContentPanelId } from '../composables/useIdePanels'
import { useWindowChrome } from '../composables/useWindowChrome'
import { useIdeFileOpeners } from '../composables/useIdeFileOpeners'
import { useProjectPackIcons } from '../composables/useProjectPackIcons'
import { useProjectDocumentServices } from '../composables/useProjectDocumentServices'
import type { CreateProjectResult, LibraryCreateRequest } from '../utils/libraryTypes'
import { useIdePreviewServices } from '../composables/useIdePreviewServices'
import { useIdeProjectCommands } from '../composables/useIdeProjectCommands'
import { useTexturePreviews } from '../composables/useTexturePreviews'
import { TexturePreviewKey } from '~/workbench/codeEditor/texturePreviewKey'
import { GitChangesKey } from '~/workbench/codeEditor/gitChangesKey'
import { useGitChangesSource } from '~/composables/useGitChangesSource'
import { useIdeSidebarLayout } from '../composables/useIdeSidebarLayout'
import { useIdeSidebarHost } from '../composables/useIdeSidebarHost'
import type { SidebarClipboardTarget } from '~/shared/sidebarHost'
import { agentActions, draftTestActions } from '~/workbench/agent/agentActions'
import { AgentControllerKey, createAgentController } from '~/workbench/agent/useAgentSidebar'
import type { DraftTests } from '~/workbench/agent/agentSession'
import { createIdeAgentWorkspace } from '~/workbench/agent/ideAgentWorkspace'
import { useContentLogDiagnostics } from '../composables/useContentLogDiagnostics'
import { useMinecraftSync } from '~/composables/useMinecraftSync'
import { useExportStatus } from '~/composables/useExportStatus'
import { useServerMove } from '~/composables/useServerMove'
import { useSessionProfile } from '~/composables/useSessionProfile'
import { useDeviceLink } from '~/composables/useDeviceLink'
import { useLiveReload } from '~/composables/useLiveReload'
import { useBuildMethod } from '~/composables/useBuildMethod'
import {
  DEFAULT_PROFILE,
  developmentProfile,
  exportChannels,
  findProfile,
  profileLabel,
  serverPin,
  withServerTarget
} from '~/shared/buildProfiles'
import { hostErrorFromUnknown } from '@salpland/ide-runtime/protocol'
import { isBdsActive, useBdsServer } from '../composables/useBdsServer'
import { useProjectDiagnostics } from '../composables/useProjectDiagnostics'
import { useProjectLint } from '../composables/useProjectLint'
import { useIdePanelHost } from '../composables/useIdePanelHost'
import { useIdeTextureCreation } from '~/features/texture/useIdeTextureCreation'
import { useIdeVoxelCreation, type WorldCreateInput } from '~/composables/useIdeVoxelCreation'
import { useIdeAppActions, type IdeEditorActionsHandle } from '../composables/useIdeAppActions'
import type { TemplateExportTarget, WorldDiscoveryStatus } from '../utils/templateExport'
import { browserStorage, readStored, writeStored } from '../utils/persistentStorage'
import { useIdeExtensions } from '../composables/useIdeExtensions'
import { useBottomPanel } from '../composables/useBottomPanel'
import { useTerminalSessions } from '../composables/useTerminalSessions'
import type { BottomPanelDescriptor } from '../utils/bottomPanels'
import { summarizeProblemPaths } from '../utils/problems'
import { formatBundledNotices, loadBundledNotices } from '../utils/bundledNotices'
import { retainReadonlyResourcePath } from '~/workbench/resources/resourceAccess'
import { isContentEditableTarget, isUiInputTarget } from '../utils/keyboard'
import { onKeybindChange, type IdeAction, type KeybindTarget } from '../utils/actions'
import { createKeybindChords } from '../utils/keybindChords'
import { editorKeybindTargets } from '~/workbench/codeEditor/editorKeymapMetadata'
import type { TextureCreateDraft, TextureCreateInput } from '~/shared/assets/textureCreation'

const STRUCTURE_PATH = /\.mcstructure$/i

export function useIdeIndexPage() {
  async function revealNativePath(path: string): Promise<void> {
    const native = await import('@salpland/ide-runtime/desktop')
    await native.revealNativePath(path)
  }
  const toast = useToast()
  const editorPrefs = useEditorPrefs()
  const idePrefs = useIdePrefs()
  const persistentStorage = browserStorage()
  const documents = createIdeDocuments()
  const openedFiles = createOpenedFileStore()
  setContext(IdeDocumentsKey, documents)
  setContext(IdeActivationKey, documents.activation)
  setContext(VoxelClipboardKey, documents.voxelClipboard)
  const documentLifetime = createProjectDocumentLifetime(documents)
  const initialProjectId = readStored(persistentStorage, 'salp-last-workspace-id')
  const folderSetup = useFolderSetupPrompt()
  const workspace = useProjectWorkspace({
    initialProjectId,
    async beforeReleaseCurrent(current, next) {
      await documentLifetime.beforeReleaseCurrent(current, next)
      if (next) openedFiles.clear()
    },
    // Saving would recreate the deleted folder, so offer only discard or keep editing.
    closeMissingProject: close =>
      withDirtyGuard(
        close,
        'Project folder missing',
        'The project folder was moved or deleted. Close the project and discard unsaved changes?',
        false
      ),
    confirmFolderSetup: folderSetup.ask
  })
  const extensions = useIdeExtensions({
    project: workspace.project,
    currentProject: workspace.currentProject
  })
  const editorColorMode = createMemo(() => extensions.resolvedTheme().mode)
  const editorTheme = createMemo(() => extensions.resolvedTheme())
  const windowChrome = useWindowChrome({
    native: createMemo(() => workspace.runtimeKind() === 'tauri')
  })
  const windowChromeStyle = windowChrome.style
  const dashboardGroupStyle = {
    position: 'relative',
    inset: 'auto',
    height: 'auto',
    minHeight: '0',
    flex: '1 1 auto',
    overflow: 'hidden'
  }
  const panels = useIdePanels({
    primarySide: () => idePrefs.defaultSidebarSide(),
    storage: persistentStorage
      ? {
          read: () => readStored(persistentStorage, 'salp-ide-shell-layout'),
          write: value => writeStored(persistentStorage, 'salp-ide-shell-layout', value)
        }
      : null
  })
  const mobileViewport = createSignal(
    typeof window !== 'undefined' && window.matchMedia('(max-width: 1023px)').matches
  )
  const gitStatusPanelVisible = createMemo(() =>
    mobileViewport[0]()
      ? panels.activePanel() === 'explorer' || panels.activePanel() === 'sourceControl'
      : panels.isPaneVisible('explorer') || panels.isPaneVisible('sourceControl')
  )
  const {
    gitStatus,
    gitStatusByPath,
    onGitStatusChange,
    refreshGitStatus,
    refreshGitStatusQuietly,
    refreshGitStatusOnWindowFocus,
    refreshGitStatusOnVisibilityChange,
    stopGitStatusPolling
  } = useIdeGitStatus({
    project: workspace.project,
    panelVisible: gitStatusPanelVisible
  })
  const openCreateProjectRequest = createSignal(0)
  async function revealInFileManager(path: string) {
    const operation = captureProjectOperation(workspace.currentProject, documents)
    if (workspace.runtimeKind() !== 'tauri' || !operation || operation.project.origin !== 'native')
      return
    const native = await operation.run(() => import('@salpland/ide-runtime/desktop'))
    await operation.run(() => native.revealNativeProjectPath(operation.project.locationKey, path))
  }
  /** Bound once the file openers exist; they depend on the language service. */
  let openDocumentationLocation: (
    path: string,
    position?: { line: number; character: number }
  ) => Promise<unknown> = async () => undefined
  const languageService = useLanguageService({
    project: workspace.project,
    flowFor: path =>
      fileOpeners.fileEditorChoices(path).some(choice => choice.id === 'flow')
        ? () => void fileOpeners.openWith('flow', path)
        : undefined,
    openLocation: (path, position) => openDocumentationLocation(path, position),
    currentProject: workspace.currentProject,
    subscribeProjectChange: workspace.subscribeProjectChange,
    ...createProjectLanguageOperations({
      project: workspace.project,
      documents,
      captureFileChangeNotifications: () => previewServices.captureFileChangeNotifications(),
      rename: input => applyExplorerMutation(input)
    }),
    async resolveDirectoryHandle(project) {
      if (project.origin === 'native') {
        return null
      }
      return resolveWebProjectDirectoryHandle(project)
    }
  })
  const previewServices = useIdePreviewServices({
    workspace,
    documents,
    languageService,
    refreshGitStatus: refreshGitStatusQuietly,
    // The build session is created later; editors create files only after setup.
    scheduleWatchBuild: path => build.scheduleWatchBuild(path),
    packRoots: () => packRoots[0](),
    settleEdits: () => persistence.flushOverlays(),
    removeFile: path => applyExplorerMutation({ kind: 'delete', path }),
    projectNamespace: () => projectCommands.projectNamespace[0](),
    fileCreated: () => explorerRevision[1](previous => previous + 1)
  })
  const {
    emitAssetChange,
    notifyWorkspaceFileChange,
    captureFileChangeNotifications,
    modelPreviewContext: projectModelPreviewContext,
    projectResourceServices: projectOnlyResourceServices,
    imageEditContext: projectImageEditContext,
    particlePreviewContext: projectParticlePreviewContext,
    markProjectIndexDirty,
    requestFeatureGroup: requestFeatureGroupFor
  } = previewServices
  const openedFileServices = useOpenedFileServices(openedFiles, documents, {
    model: projectModelPreviewContext,
    image: projectImageEditContext,
    particle: projectParticlePreviewContext,
    resources: projectOnlyResourceServices,
    subscribeProjectChange: workspace.subscribeProjectChange
  })
  const modelPreviewContext = createMemo(() =>
    projectModelPreviewContext() || openedFiles.count[0]() ? openedFileServices.model() : null
  )
  const imageEditContext = createMemo(() =>
    projectImageEditContext() || openedFiles.count[0]() ? openedFileServices.image() : null
  )
  const particlePreviewContext = createMemo(() =>
    projectParticlePreviewContext() || openedFiles.count[0]() ? openedFileServices.particle() : null
  )
  const projectResourceServices = createMemo(() =>
    projectOnlyResourceServices() || openedFiles.count[0]()
      ? {
          ...openedFileServices.resources(),
          importExternalFile: (path: string) =>
            isOpenedFilePath(path)
              ? fileIntake.importOpened(path)
              : vanillaResources.importFile(path)
        }
      : null
  )
  const toFileUriFn = createMemo(() => {
    if (!languageService.connection[0]()) {
      return null
    }
    return (path: string) => languageService.toFileUri(path) ?? path
  })
  const editorContexts = createMemo(() => {
    const owner = captureProjectOperation(workspace.currentProject, documents)
    const git = owner?.project.git
    return {
      ...composeIdeEditorContexts({
        model: modelPreviewContext(),
        texture: imageEditContext(),
        particle: particlePreviewContext(),
        textureActions: {
          updatePreview: payload => documents.updateMediaObjectUrl(payload.path, payload.objectUrl),
          requestSetup: onTextureSetup
        },
        project: () => workspace.project(),
        controller: () => documents.controller
      }),
      git:
        owner && git
          ? {
              git,
              changed: async (worktreeChanged: boolean) => {
                await owner.run(() => refreshGitStatusQuietly())
                if (worktreeChanged) await owner.run(() => onGitWorktreeChanged())
              },
              guard: async (operation: () => Promise<void>) => {
                try {
                  return await owner.run(() =>
                    withDirtyGuard(
                      () => owner.run(operation),
                      'Unsaved changes before resolving conflict',
                      'Save your unsaved editor changes before replacing the conflicted file?'
                    )
                  )
                } catch (cause) {
                  if (owner.isCurrent()) throw cause
                  return false
                }
              },
              async editSource(path: string) {
                // Pin the real file so closing the comparison cannot drop an unsaved edit.
                const source = documents.getByPath(path) ? undefined : await owner.readText(path)
                owner.assertCurrent()
                const existing = documents.getByPath(path)
                if (existing) documents.pin(existing.id)
                else if (source !== undefined)
                  documents.open({ path, content: source, activate: false, preview: false })
                else return
                const resource = documents.getResource(path)
                await resource?.flush()
                owner.assertCurrent()
                return resource?.document.canEdit() ? resource : undefined
              },
              openSource: (path: string) =>
                owner.run(() => openExplorerFileAsText(path, { preview: false }))
            }
          : null
    }
  })
  // Availability only: `useBottomPanel` reads this immediately, before the
  // build and terminal sessions exist. Badges/status are added in `panelTabs`.
  const bottomPanelDescriptors = createMemo<BottomPanelDescriptor[]>(() => [
    { id: 'compiler', label: 'Build', icon: 'i-lucide-hammer' },
    {
      id: 'problems',
      label: 'Problems',
      icon: 'i-lucide-circle-alert',
      available: !!workspace.project()
    },
    {
      id: 'terminal',
      label: 'Terminal',
      icon: 'i-lucide-square-terminal',
      available: workspace.runtimeKind() === 'tauri' && !!workspace.project()
    },
    {
      id: 'language',
      label: 'Language Server',
      icon: 'i-lucide-message-square-code',
      available: !!workspace.project()
    },
    {
      id: 'debugger',
      label: 'Debugger',
      icon: 'i-lucide-bug',
      available: workspace.runtimeKind() === 'tauri' && !!workspace.project()
    },
    {
      id: 'performance',
      label: 'Performance',
      icon: 'i-lucide-activity',
      available: workspace.runtimeKind() === 'tauri' && !!workspace.project()
    },
    {
      id: 'server',
      label: 'Server',
      icon: 'i-lucide-server',
      available: workspace.runtimeKind() === 'tauri' && workspace.project()?.origin === 'native'
    }
  ])
  /** Maximized panels take over the editor area until restored or closed. */
  const panelMaximized = createSignal(false)
  const bottomPanel = useBottomPanel({
    descriptors: bottomPanelDescriptors,
    activeStorageKey: 'salp-ide-bottom-tab',
    storageKey: 'salp-ide-build-height',
    openStorageKey: 'salp-ide-build-open',
    defaultSize: 208,
    minSize: 120,
    maxSize: 480,
    collapseThreshold: 72,
    defaultOpen: false
  })
  const buildPanel = bottomPanel
  const {
    sidebarCollapsed,
    openSidebarPane,
    toggleSidebarPane,
    toggleSidebarRegion,
    onSidebarCollapsedUpdate
  } = useIdeSidebarLayout({
    panels,
    persistentStorage,
    storageKey: region => `salp-ide-layout-sidebar-${IDE_SIDEBAR_REGION_STORAGE_IDS[region]}`,
    canOpen: id => canOpenSidebarPane(id as SidebarPaneId, !!workspace.project())
  })
  const editorRef = createSignal<IdeEditorActionsHandle | null>(null)
  const scriptDebugger = provideScriptDebugger(
    createMemo(() => workspace.runtimeKind() === 'tauri'),
    workspace.project,
    async (path, line, column) => {
      const operation = captureProjectOperation(workspace.currentProject, documents)
      if (!operation) throw new StaleProjectOperation()
      const files = await operation.run(() =>
        previewServices.listProjectFilesCached(operation.project)
      )
      const matches = files.includes(path)
        ? [path]
        : files.filter(file => debuggerPath(file) === debuggerPath(path))
      if (matches.length !== 1)
        throw new Error(
          matches.length
            ? `${path} matches ${matches.length} project files; cannot tell which one Minecraft is running.`
            : `${path} is not part of this project.`
        )
      await operation.run(() => openProblem(matches[0]!, line, column))
      return matches[0]!
    },
    {
      project: () =>
        workspace.project()?.origin === 'native'
          ? {
              rootPath: workspace.project()!.locationKey,
              mode: workspace.buildMode(),
              // Its output is where the scripts Minecraft runs come from.
              profile: workspace.buildProfile()
            }
          : null,
      revealOutput: async path => {
        const operation = captureProjectOperation(workspace.currentProject, documents)
        if (!operation) return
        const absolute = /^(?:\/|[a-zA-Z]:[\\/])/.test(path)
          ? path
          : `${operation.project.locationKey}/${path}`
        const native = await operation.run(() => import('@salpland/ide-runtime/desktop'))
        await operation.run(() => native.revealNativePath(absolute))
      },
      build: async () => {
        const owner = captureProjectOperation(workspace.currentProject, documents)
        if (!owner) throw new StaleProjectOperation()
        await ensureDevelopmentProfile()
        // Profile replacement changes the build session while retaining the authored workspace.
        owner.assertAuthoredCurrent()
        const operation = captureProjectOperation(workspace.currentProject, documents)!
        await operation.run(() => build.runBuild())
        if (build.state[0]().phase !== 'success')
          throw new Error('Development build failed. Check the Build panel before debugging.')
      }
    }
  )
  /** Debugging needs room for the stack, variables and console side by side. */
  function showDebugger() {
    bottomPanel.selectTab('debugger')
    if (bottomPanel.size() < 300) bottomPanel.setSize(300)
  }
  createEffect(
    () => scriptDebugger.status(),
    (_nativeNext, _nativePrevious) => {
      untrack(() => {
        const status = _nativeNext
        const previous = _nativePrevious!

        if (status === 'paused' && previous !== 'paused') showDebugger()
      })
    },
    { defer: true }
  )
  const fileOpeners = useIdeFileOpeners({
    workspace,
    openedFiles,
    documents,
    panels,
    languageService,
    modelPreviewContext,
    textureContext: imageEditContext,
    requestFeatureGroup: requestFeatureGroupFor,
    editor: editorRef[0],
    structureRoot: () => packRoots[0]().behaviorPack ?? 'BP',
    savedGroups: {
      enabled: () => preferenceSnapshot().openSavedGroupForFile,
      openForFile: (path, isCurrent) => savedTabGroups.openForFile(path, isCurrent)
    }
  })
  let licensesPath: string | undefined
  /** Formatted once per session; project switches clear loose files but not this text. */
  let licensesBytes: Promise<Uint8Array> | undefined
  /** Bundled notices open as a read-only loose file, so they work with or without a project. */
  async function openLicenses(version?: string) {
    if (!licensesPath || !openedFiles.has(licensesPath)) {
      const pending = (licensesBytes ??= loadBundledNotices().then(payload =>
        new TextEncoder().encode(formatBundledNotices(payload, version))
      ))
      pending.catch(() => {
        if (licensesBytes === pending) licensesBytes = undefined
      })
      const bytes = await pending
      licensesPath = openedFiles.add({
        id: 'salp:third-party-notices',
        name: 'THIRD-PARTY-NOTICES.txt',
        read: async () => bytes,
        write: async () => {
          throw new Error('Third-party notices are read only')
        }
      })
      retainReadonlyResourcePath(licensesPath)
    }
    await fileOpeners.openExplorerFile(licensesPath, { preview: false })
  }
  openDocumentationLocation = (path, position) =>
    fileOpeners.openFileLocation(
      path,
      position && position.line + 1,
      position && position.character + 1
    )
  const commandBarOpen = createSignal(false)
  const commandBarMode = createSignal<'quickOpen' | 'commands'>('quickOpen')
  const aboutOpen = createSignal(false)
  /** The guided tour on screen and its step; null when none is. */
  const guidedTour = createSignal<{ id: GuidedTourId; step: number; stepId?: string } | null>(null)
  const settingsOpen = createSignal(false)
  /** Settings page to show when the dialog opens; null keeps the default page. */
  const settingsSection = createSignal<string | null>(null)
  const createTextureOpen = createSignal(false)
  const createTextureTarget = createSignal<TextureCreateDraft>({
    mode: 'normal',
    directory: '',
    resourceRoot: 'RP'
  })
  const explorerRevision = createSignal(0)
  const worldRoots = createSignal<string[]>([DEFAULT_WORLD_DIRECTORY])
  let stopNativeMenu: (() => void) | null = null
  let stopNativeClose: (() => void) | null = null
  let stopUpdateChannel: (() => void) | null = null
  let nativeListenersDisposed = false
  const dirtyGuardRequest = createSignal<
    import('../composables/useDirtyWorkspaceGuard').DirtyGuardRequest | null
  >(null)
  const editorCursor = createSignal<{ line: number; column: number } | null>(null)
  const footerHints = createSignal<FooterHint[]>([])
  const discoveredWorlds = createSignal<WorldEntry[]>([])
  const templateWorlds = createSignal<TemplateExportTarget[]>([])
  const worldDiscovery = createSignal<WorldDiscoveryStatus>('searching')
  let worldDiscoveryScope: { project: unknown; runtime: unknown } | null = null
  let worldDiscoveryRequest = 0
  const rememberedFilePath = createSignal<string | null>(null)
  onCleanup(
    documents.subscribeActivation(() => {
      rememberedFilePath[1](() => null)
    })
  )
  createEffect(
    () => (() => documents.activeTab())(),
    (_nativeNext, _nativePrevious) => {
      untrack(() => {
        const tab = _nativeNext

        if (tab && tab.kind !== 'agent' && tab.path) rememberedFilePath[1](() => tab.path)
      })
    }
  )
  const activeFilePath = createMemo(() => {
    const tab = documents.activeTab()
    if (tab && tab.kind !== 'agent' && tab.path) return tab.path
    return rememberedFilePath[0]()
  })
  const activeLanguage = createMemo(() =>
    activeFilePath() ? (documents.getByPath(activeFilePath()!)?.language ?? null) : null
  )
  const activeFileLabel = createMemo(() =>
    activeFilePath() && openedFiles.has(activeFilePath()!)
      ? (activeFilePath()!.split('/').pop() ?? activeFilePath())
      : activeFilePath()
  )
  const hasProject = workspace.hasProject
  /** Loose files shown by open tabs, including a composite editor's extra sources. */
  const shownLooseFiles = createMemo(() => {
    const shown = new Set<string>()
    for (const tab of documents.tabs()) {
      if (!('path' in tab)) continue
      for (const path of [tab.path, ...(tab.lifecycle?.sourcePaths?.(tab) ?? [])])
        if (openedFiles.isLoose(path)) shown.add(path)
    }
    return shown
  })
  createEffect(shownLooseFiles, shown => openedFiles.retainShown(shown))
  const hasEditor = createMemo(() => hasProject() || shownLooseFiles().size > 0)
  const dirtyCount = createMemo(() => {
    return documents.dirtyCount()
  })
  const desktopSidebarPaneId = createMemo<SidebarPaneId | null>(() =>
    mobileViewport[0]() || !hasProject() ? null : panels.regionPanes().left
  )
  const desktopSecondaryPaneId = createMemo<SidebarPaneId | null>(() =>
    mobileViewport[0]() || !hasProject() ? null : panels.regionPanes().right
  )
  const toggleSidebar = () => toggleSidebarRegion('left')
  const toggleSecondarySidebar = () => toggleSidebarRegion('right')
  const mobileSidebarPaneId = createMemo<SidebarPaneId | null>(() => {
    const id = panels.activePanel()
    return isSidebarPaneId(id) ? id : null
  })
  function openGitDiff(diff: GitDiff, originalPath?: string | null) {
    if (!diff.path) return
    panels.showPanel('editor')
    documents.openDiff({
      path: diff.path,
      originalPath: diff.originalPath ?? originalPath,
      patch: diff.patch,
      original: diff.original,
      modified: diff.modified,
      texture: diff.texture,
      staged: diff.staged
    })
  }
  function updateMobileViewport() {
    mobileViewport[1](() => isMobileViewport())
  }
  async function onGitWorktreeChanged() {
    const operation = captureProjectOperation(workspace.currentProject, documents)
    if (!operation) return
    try {
      await operation.run(() =>
        operation.controller.rescan('', {
          publishMutation: async () => {
            await operation.run(() =>
              operation.project.session.applyChanges([{ path: '', kind: 'rescan' }])
            )
          }
        })
      )
      // Browsers have no file events that would start a watch build.
      build.scheduleWatchBuild()
    } catch (err) {
      if (!operation.isCurrent()) return
      toast.add({
        title: 'Workspace refresh failed',
        description: err instanceof Error ? err.message : String(err),
        color: 'warning',
        icon: 'i-lucide-refresh-cw'
      })
    }
  }
  function openCommandBar(mode: 'quickOpen' | 'commands' = 'quickOpen') {
    commandBarMode[1](() => mode)
    commandBarOpen[1](() => true)
  }
  async function refreshDiscoveredWorlds() {
    const request = ++worldDiscoveryRequest
    const opened = workspace.currentProject()
    const runtime = workspace.snapshot().runtimeKind
    const operation = captureProjectOperation(workspace.currentProject, documents)
    const stillCurrent = () =>
      request === worldDiscoveryRequest &&
      workspace.snapshot().runtimeKind === runtime &&
      workspace.currentProject() === opened &&
      (!opened || operation?.isCurrent() === true)
    // Later refreshes (menu open, focus) keep the last result instead of flickering to searching.
    if (worldDiscoveryScope?.project !== opened || worldDiscoveryScope.runtime !== runtime) {
      worldDiscoveryScope = { project: opened, runtime }
      templateWorlds[1](() => [])
      worldDiscovery[1](() => 'searching')
    }
    let failed = false
    const settle = () => worldDiscovery[1](() => (failed ? 'failed' : 'ready'))
    async function projectTargets(): Promise<TemplateExportTarget[]> {
      if (!opened || !stillCurrent()) return []
      try {
        const worlds =
          runtime === 'tauri'
            ? await listConfiguredWorlds(opened.locationKey)
            : await listConfiguredWorlds(operation!.fs)
        if (!stillCurrent()) return []
        return worlds.map(world => ({
          name: world.name,
          path: world.path,
          location: 'project' as const
        }))
      } catch {
        failed = true
        return []
      }
    }
    if (runtime !== 'tauri') {
      discoveredWorlds[1](() => [])
      const targets = await projectTargets()
      if (!stillCurrent()) return
      templateWorlds[1](() => targets)
      settle()
      return
    }
    try {
      const desktop = await import('@salpland/ide-runtime/desktop')
      // Installed Minecraft listing and configured project targets are independent.
      const [listing, targets] = await Promise.all([
        opened ? desktop.listNativeWorlds(opened.locationKey) : desktop.listNativeMinecraftWorlds(),
        projectTargets()
      ])
      if (!stillCurrent()) return
      discoveredWorlds[1](() => listing.minecraftWorlds)
      const installed = listing.minecraftWorlds.map(world => ({
        name: world.name,
        displayName: world.displayName,
        path: world.path,
        location: 'minecraft' as const
      }))
      templateWorlds[1](() => [...targets, ...installed])
      settle()
    } catch {
      if (!stillCurrent()) return
      failed = true
      discoveredWorlds[1](() => [])
      const targets = await projectTargets()
      if (!stillCurrent()) return
      templateWorlds[1](() => targets)
      settle()
    }
  }
  const startupFallbackSettled = createSignal(false)
  let startupFallbackTimer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
    startupFallbackTimer = undefined
    startupFallbackSettled[1](() => true)
  }, 2000)
  onCleanup(() => {
    if (startupFallbackTimer !== undefined) {
      clearTimeout(startupFallbackTimer)
      startupFallbackTimer = undefined
    }
  })
  const startupSettled = createMemo(
    () => languageService.diagnosticsSettled[0]() || startupFallbackSettled[0]()
  )
  createEffect(
    () =>
      (() =>
        [
          startupSettled() || panels.isPaneVisible('worlds'),
          workspace.runtimeKind(),
          workspace.project(),
          documents.activationRevision()
        ] as const)(),
    ([allowed]) => {
      if (!allowed) return
      untrack(() => {
        void refreshDiscoveredWorlds()
      })
    }
  )
  createEffect(
    () =>
      [startupSettled() || panels.isPaneVisible('sourceControl'), workspace.project()?.id] as const,
    ([allowed, projectId]) => {
      if (!allowed || !projectId) return
      untrack(refreshGitStatusQuietly)
    }
  )
  function openProjectCreation() {
    panels.hideSidebarForLibrary()
    panels.showPanel('library')
    openCreateProjectRequest[1](previous => previous + 1)
  }
  function consumeCreateProjectRequest(request: number) {
    if (request === openCreateProjectRequest[0]()) {
      openCreateProjectRequest[1](() => 0)
    }
  }
  /** Resolves once the project opened, failed or was cancelled, so New project can stay open until then. */
  async function handleCreateProject(payload: LibraryCreateRequest): Promise<CreateProjectResult> {
    let result: CreateProjectResult = { kind: 'cancelled' }
    const create = () =>
      payload.destination === 'native'
        ? workspace.createNativeProject(payload)
        : payload.destination === 'library' && payload.libraryId
          ? workspace.createInLibrary(payload.libraryId, payload)
          : workspace.createBrowserProject(payload)
    await withDirtyGuard(async () => {
      result = await create()
    })
    return result
  }
  function openRecentProject(id: string) {
    if (workspace.project()?.id === id) {
      openSidebarPane('explorer')
      if (!isMobileViewport()) {
        panels.showPanel('editor')
      }
      return
    }
    void withDirtyGuard(() => workspace.openProject(id))
  }
  function onFooterHintsChange(hints: FooterHint[]) {
    footerHints[1](() => hints)
  }
  const dirtyGuard = useDirtyWorkspaceGuard({
    dirtyCount,
    request: dirtyGuardRequest,
    hasPendingEdits: () => editorRef[0]()?.hasPendingEdits?.() ?? false,
    hasUnsavedChanges: documents.hasUnsavedChanges,
    onDiscard: () => recovery.discard()
  })
  async function saveAllDirty(): Promise<void> {
    if (dirtyCount() === 0) {
      return
    }
    await editorRef[0]()?.saveAll()
  }
  async function withDirtyGuard(
    action: () => void | Promise<void>,
    title = 'Unsaved changes',
    description = 'You have unsaved changes. Save them before continuing?',
    allowSave = true
  ): Promise<boolean> {
    // File System Access pickers require the originating click's user activation.
    // Only await a pane flush when accepted edits are actually pending.
    if (editorRef[0]()?.hasPendingEdits?.()) {
      try {
        await Promise.all(documents.tabs().map(tab => editorRef[0]()?.flushTab?.(tab.id)))
        await documents.controller.flush()
      } catch (cause) {
        toast.add({
          title: 'Could not finish pending edits',
          description: cause instanceof Error ? cause.message : String(cause),
          color: 'error'
        })
        return false
      }
    }
    if (!dirtyGuard.hasDirty()) {
      await action()
      return true
    }
    const ok = await dirtyGuard.confirmLeave(title, description, saveAllDirty, allowSave)
    if (!ok) {
      return false
    }
    const originalProject = workspace.project()
    const controller = documents.controller
    const activation = controller.captureOperation(() => documents.controller === controller)
    try {
      await action()
    } finally {
      const reopened = workspace.project()
      const sameProject = originalProject && reopened && controller.ownsAuthoredProject(reopened)
      if (sameProject && activation.isCurrent() && dirtyGuard.hasDirty())
        await recovery.resumeDiscarded()
    }
    return true
  }
  const exportStatus = useExportStatus({
    scope: () => {
      const project = workspace.project()
      return project
        ? JSON.stringify([project.locationKey, workspace.buildMode(), workspace.buildProfile()])
        : null
    },
    resources: documents.resources
  })
  const buildSource = useBuildSource({
    configuration: () => sessionProfile.configuration(untrack(workspace.buildProfile))
  })
  const buildSession = useBuildSession({
    source: buildSource.session,
    project: workspace.project,
    currentProject: workspace.currentProject,
    subscribeProjectChange: workspace.subscribeProjectChange,
    beforeBuild: async () => {
      const operation = captureProjectOperation(workspace.currentProject, documents)
      if (!operation) throw new StaleProjectOperation()
      if (projectCommands.exportBusy[0]())
        throw new Error('Wait for the current export to finish before building.')
      await operation.run(() => operation.controller.waitForWrites())
    },
    buildMode: workspace.buildMode,
    setBuildMode: workspace.setBuildMode,
    buildProfile: workspace.buildProfile,
    // Choosing a profile keeps the server among its targets in the same request.
    setBuildProfile: (profile, mode) =>
      workspace.setBuildProfile(profile, mode, sessionProfile.configuration(profile))
  })
  const build = {
    ...buildSession,
    /** Project files changed; `path` when a single one was saved. */
    scheduleWatchBuild(path?: string) {
      exportStatus.changed(path)
      buildSession.scheduleWatchBuild()
    }
  }
  const projectLint = useProjectLint({
    project: workspace.project,
    captureOwner: () => captureProjectOperation(workspace.currentProject, documents),
    ownerRevision: () => documents.activationRevision(),
    overlays: () =>
      documents
        .files()
        .filter(file => documents.isDirty(file))
        .map(file => ({
          path: file.path,
          text: documents.getResource(file.path)?.source.value ?? ''
        })),
    beforeLint: async () => {
      const operation = captureProjectOperation(workspace.currentProject, documents)
      if (!operation) throw new StaleProjectOperation()
      await operation.run(() => operation.controller.flush())
    },
    applyPlan: createProjectLintPlanApplier({
      project: workspace.project,
      documents,
      created: path => onExplorerMutated({ kind: 'create', path })
    })
  })
  // Saving changes what lint reads from disk; re-check once saves settle.
  createEffect(
    () => dirtyCount(),
    (_nativeNext, _nativePrevious) => {
      untrack(() => {
        const count = _nativeNext
        const previous = _nativePrevious!

        if (previous !== undefined && count < previous) projectLint.schedule()
      })
    },
    { defer: true }
  )
  // Register after build is initialized: watch evaluates its source immediately.
  createEffect(
    () => (() => build.state[0]().phase)(),
    (_nativeNext, _nativePrevious) => {
      untrack(() => {
        const phase = _nativeNext
        const previous = _nativePrevious!

        if (phase === 'success' && previous !== 'success') scriptDebugger.onBuildSucceeded()
      })
    },
    { defer: true }
  )
  const terminal = useTerminalSessions({
    project: workspace.project,
    currentProject: workspace.currentProject,
    subscribeProjectChange: workspace.subscribeProjectChange
  })
  const projectCommands = useIdeProjectCommands({
    workspace,
    documents,
    languageService,
    editor: editorRef[0],
    toast,
    commandBarOpen,
    activeFilePath,
    markProjectIndexDirty,
    openExplorerFile,
    beforeExport: async () => {
      const operation = captureProjectOperation(workspace.currentProject, documents)
      if (!operation) throw new StaleProjectOperation()
      if (build.isBuilding())
        throw new Error('Wait for the current build to finish before exporting.')
      await operation.run(() => operation.controller.waitForWrites())
    },
    exportSourceRevision: () => documents.controller.storageRevision,
    exportStarted: exportStatus.start,
    listProjectFiles: opened => {
      if (!opened) return Promise.resolve([])
      return previewServices.listProjectFilesCached(opened)
    }
  })
  const projectFileList = (): Promise<string[]> | string[] => {
    const opened = workspace.project()
    return opened ? previewServices.listProjectFilesCached(opened) : []
  }
  const contentLog = useContentLogDiagnostics({
    project: workspace.project,
    native: createMemo(
      () => workspace.runtimeKind() === 'tauri' && workspace.project()?.origin === 'native'
    ),
    files: projectFileList,
    enabled: createMemo(
      () => startupSettled() || (bottomPanel.open() && bottomPanel.activeTab() === 'problems')
    )
  })
  const bdsServer = useBdsServer({
    project: workspace.project,
    profile: workspace.buildProfile,
    native: createMemo(
      () => workspace.runtimeKind() === 'tauri' && workspace.project()?.origin === 'native'
    ),
    toast,
    enabled: createMemo(
      () => startupSettled() || (bottomPanel.open() && bottomPanel.activeTab() === 'server')
    )
  })
  const minecraftSync = useMinecraftSync({
    project: workspace.project,
    native: createMemo(
      () => workspace.runtimeKind() === 'tauri' && workspace.project()?.origin === 'native'
    ),
    toast,
    profile: workspace.buildProfile,
    preview: () => findProfile(projectCommands.buildProfiles(), workspace.buildProfile()).preview,
    async configureSession(configuration) {
      const { overwrite, ...lasting } = sessionProfile.withServer(configuration)
      // Only what builds next may replace packs.
      const draft = buildSource.selected()
      await workspace.configureSession(draft ? lasting : { ...lasting, overwrite })
      if (draft && buildSource.selected() === draft)
        buildSource.configure({ ...lasting, overwrite })
    },
    runBuild: async () => {
      const operation = captureProjectOperation(workspace.currentProject, documents)
      if (!operation) return
      openConsole()
      await editorRef[0]()?.saveAll()
      if (!operation.isCurrent()) return
      await build.runBuild()
    }
  })
  /** The draft devices were last offered. */
  let sentDraft: string | null = null
  const deviceLink = useDeviceLink({
    project: workspace.project,
    native: createMemo(
      () => workspace.runtimeKind() === 'tauri' && workspace.project()?.origin === 'native'
    ),
    followsBuilds: () =>
      workspace.buildMode() === 'debug' &&
      findProfile(projectCommands.buildProfiles(), workspace.buildProfile()).targets.includes(
        'device'
      ),
    describe() {
      const project = untrack(workspace.project)?.name ?? ''
      const draft = buildSource.selected()
      const name = draft ? `${draft.title} – ${project}` : project
      const development = untrack(workspace.buildMode) === 'debug'
      // The profile device exports use, and the label of the export it makes.
      const profile = development ? untrack(workspace.buildProfile) : 'dev'
      const summary = findProfile(projectCommands.buildProfiles(), profile)
      const made =
        summary.exports.find(item => (item.format ?? 'mcaddon') === 'mcaddon') ?? summary.exports[0]
      const label = profileLabel({
        name: profile,
        mode: 'debug',
        label: made?.label ?? summary.label
      })
      return { name, profile, ...(label ? { label } : {}) }
    },
    async developmentExport() {
      const opened = workspace.project()
      if (!opened) throw new Error('No project is open.')
      // Without the session, the export would leave out unsaved edits.
      if (!opened.session) throw new Error('The project’s build session isn’t open yet.')
      const session = await buildSource.session(opened)
      sentDraft = session === opened.session ? null : (buildSource.selected()?.title ?? null)
      const [result] = await exportProject({
        rootPath: opened.locationKey,
        session,
        // The profile the session builds with, so its built packs are reused.
        profile: developmentProfile(untrack(workspace.buildMode), untrack(workspace.buildProfile)),
        format: 'mcaddon',
        forDevice: true
      })
      if (!result?.allocation) throw new Error('The project has no packs to export.')
      const identity = result.allocation.identity
      return {
        label: `${identity.channel} ${identity.version.join('.')}`,
        version: identity.version.join('.'),
        files: result.archives.map(archive => ({ name: archive.name, bytes: archive.bytes }))
      }
    }
  })
  const buildMethod = useBuildMethod({
    asking: idePrefs.askBuildProfile,
    profile: workspace.buildProfile,
    targets: profile => findProfile(projectCommands.buildProfiles(), profile).targets,
    async chooseProfile(profile) {
      updatePreference('defaultBuildProfile', profile)
      await selectProfile(profile)
    },
    native: createMemo(
      () => workspace.runtimeKind() === 'tauri' && workspace.project()?.origin === 'native'
    ),
    build: full => build.runBuild('manual', full),
    project: () => workspace.currentProject()?.locationKey,
    phase: () => build.snapshot().phase,
    minecraft: {
      check: () => liveReload.checkSetup(),
      connect: () => void liveReload.setUp({ announce: true })
    },
    web: {
      download: profile => projectCommands.exportBuildAction(profile)
    },
    server: { running: () => bdsServer.active(), start: () => bdsServer.start() },
    device: { running: () => deviceLink.status().running, show: () => deviceLink.show() }
  })
  /** Try an agent thread's draft where the user tests: every build uses it until they are done. */
  const draftTests: DraftTests = {
    current: () => buildSource.selected()?.id ?? null,
    shown: () => buildSource.current()?.id ?? null,
    async test(draft) {
      const operation = captureProjectOperation(workspace.currentProject, documents)
      if (!operation) return
      // Release builds are what others get, so they are always the project's.
      await ensureDevelopmentProfile()
      if (!operation.isCurrent()) return
      buildSource.select(draft)
      build.sourceChanged()
      openConsole()
      await buildMethod.build()
    },
    move(draft) {
      buildSource.select(draft)
      buildSession.scheduleWatchBuild()
    },
    changed(id) {
      if (buildSource.selected()?.id === id) buildSession.scheduleWatchBuild()
    },
    async stop(id, kept = false) {
      const draft = buildSource.selected()
      if (!draft || (id && draft.id !== id)) return
      buildSource.select(null)
      build.sourceChanged()
      if (sentDraft === draft.title && !kept && untrack(deviceLink.status).running)
        toast.add({
          title: `Your device may still have “${draft.title}”`,
          description: 'Install the next version from its page to go back to your project.',
          color: 'info'
        })
      // Until the first Build asked where to test, the draft went nowhere either.
      if (!untrack(buildMethod.unanswered)) await build.runBuild()
    }
  }
  createEffect(
    () => workspace.buildMode() === 'production',
    release => {
      if (release && buildSource.selected()) buildSource.select(null)
    }
  )
  const liveReload = useLiveReload({
    debugger: scriptDebugger,
    projectPath: createMemo(() => {
      const project = workspace.project()
      return workspace.runtimeKind() === 'tauri' && project?.origin === 'native'
        ? project.locationKey
        : null
    }),
    // Until the first build asked where to test, builds go nowhere yet.
    reaches: createMemo(
      () =>
        !buildMethod.unanswered() &&
        findProfile(projectCommands.buildProfiles(), workspace.buildProfile()).targets.some(
          target => target === 'minecraft' || target === 'minecraftPreview'
        )
    ),
    notify: (title, description) => void toast.add({ title, description, color: 'info' })
  })
  /** Build as the user chose to test, for builds they start themselves. */
  const userBuild = {
    ...build,
    runBuild: () => buildMethod.build(),
    rebuild: () => buildMethod.build(true),
    exports: buildMethod.exports,
    exported: exportStatus.status,
    tested: buildSource.current,
    stopTesting: () => draftTests.stop()
  }
  // The page offers one project's build; another project starts it again.
  onCleanup(
    workspace.subscribeProjectChange((previous, next) => {
      // Renaming publishes the same project again; that keeps the link.
      if (previous?.locationKey === next?.locationKey) return
      buildSource.select(null)
      exportStatus.forget()
      if (untrack(deviceLink.status).running) void deviceLink.stop()
    })
  )
  // A successful build marks the content log boundary once its native state publishes,
  // refreshes the dedicated server's console, and tells Minecraft sync where it went. A build that stopped at a foreign pack offers Replace.
  createEffect(
    () => build.state[0](),
    (state, previous) => {
      // The device page shows builds as they start.
      if (state.startedAt && state.startedAt !== previous?.startedAt && !state.finishedAt)
        untrack(() => deviceLink.beforeBuild())
      if (state.finishedAt === previous?.finishedAt) {
        // A build dropped unfinished, as when sources changed while it ran.
        if (previous?.startedAt && !state.startedAt) untrack(() => deviceLink.afterCancel())
        return
      }
      if (state.phase === 'error') {
        const message = state.diagnostics[0]?.message ?? 'The build failed.'
        untrack(() => deviceLink.afterFailure(message))
      }
      if (state.phase === 'cancelled') untrack(() => deviceLink.afterCancel())
      if (state.phase === 'error' && state.overwrite) {
        const rule = state.overwrite
        untrack(() => minecraftSync.afterUnmanagedPack(rule))
        return
      }
      if (state.phase !== 'success') return
      contentLog.markBuild()
      if (state.stats) {
        const stats = state.stats
        untrack(() => minecraftSync.afterBuild(stats))
        untrack(() => deviceLink.afterBuild(stats, state.trigger))
      }
      untrack(() => bdsServer.afterBuild())
    }
  )
  /**
   * Whether the open project's server is in use, so builds publish to it too.
   * Right after switching projects, the status still describes the last one.
   */
  const serverInUse = createMemo(
    () =>
      isBdsActive(bdsServer.status[0]()?.state) &&
      bdsServer.statusPath() === workspace.project()?.locationKey
  )
  useServerMove({
    pin: () => {
      if (!serverInUse()) return null
      const profile = findProfile(projectCommands.buildProfiles(), workspace.buildProfile())
      return JSON.stringify(serverPin(profile))
    },
    start: () => bdsServer.start(),
    build: () => build.runBuild()
  })
  const sessionProfile = useSessionProfile({
    project: workspace.project,
    current: workspace.currentProject,
    profiles: projectCommands.buildProfiles,
    profilesState: projectCommands.profilesState,
    serverInUse,
    defaultProfile: idePrefs.defaultBuildProfile,
    stored: {
      read: id => readStored(persistentStorage, `salp-build-profile:${id}`),
      write: (id, profile) => writeStored(persistentStorage, `salp-build-profile:${id}`, profile)
    },
    setProfile: (profile, mode) => build.setProfile(profile, mode),
    configure: configuration => workspace.configureSession(configuration),
    runBuild: () => build.runBuild(),
    onConfigureError: (cause, server) =>
      toast.add({
        title: server ? 'Could not build into the server' : 'Could not update where builds go',
        description: hostErrorFromUnknown(cause).message,
        color: 'error'
      })
  })
  // A profile mapping packs to their own folders can't list the server too.
  createEffect(
    () => {
      if (!serverInUse()) return null
      const profile = findProfile(projectCommands.buildProfiles(), workspace.buildProfile())
      return withServerTarget(profile.targets) ? null : profile.name
    },
    (profile, previous) => {
      if (profile && profile !== previous)
        untrack(() =>
          toast.add({
            title: 'Builds don’t reach the server',
            description: `Profile ${profile} maps packs to their own folders. Add "server" to its target list to build into the server too.`,
            color: 'warning'
          })
        )
    }
  )
  const projectDiagnostics = useProjectDiagnostics({
    language: languageService.problems[0],
    build: build.state[0],
    minecraft: contentLog.problems,
    lint: projectLint.problems,
    projectRoot: createMemo(() => workspace.project()?.locationKey ?? '')
  })
  const problemSummaryByPath = createMemo(() => summarizeProblemPaths(projectDiagnostics.tallied()))
  const webProjectRoot = (): Promise<FileSystemDirectoryHandle | null> => {
    const opened = workspace.project()
    if (!opened || opened.origin === 'native') return Promise.resolve(null)
    return resolveWebProjectDirectoryHandle(opened)
  }
  const {
    packRoots,
    projectNamespace,
    resolveProjectFileIcon,
    refreshProjectContext,
    searchLoading,
    searchError,
    searchMatches,
    onProjectSearch,
    onProjectReplace,
    exportPackAction,
    exportTemplateAction,
    exportWorldAction,
    importPackAction
  } = projectCommands
  let featureCommandOwner: {
    opened: NonNullable<ReturnType<typeof workspace.currentProject>>
    session: unknown
    connection: object
    controller: typeof documents.controller
  } | null = null
  function currentFeatureOwner() {
    const opened = workspace.currentProject(),
      index = languageService.captureIndex(),
      controller = documents.controller
    if (!opened || !index) {
      featureCommandOwner = null
      return null
    }
    if (
      !featureCommandOwner ||
      featureCommandOwner.opened !== opened ||
      featureCommandOwner.connection !== index.connection ||
      featureCommandOwner.controller !== controller
    ) {
      featureCommandOwner = {
        opened,
        session: opened.session,
        connection: index.connection,
        controller
      }
    }
    return featureCommandOwner
  }
  const featureTabOwner = createMemo(() => {
    workspace.project()
    languageService.connection[0]()
    languageService.indexReady[0]()
    documents.activationRevision()
    return currentFeatureOwner()
  })
  const featureRevision = (index: number, preview: number, buildTime: number | null) =>
    JSON.stringify([index, preview, buildTime, documents.controller.storageRevision])
  const featureTabProject = useFeatureTabProject({
    owner: () => featureTabOwner(),
    revision: () =>
      featureRevision(
        languageService.indexRevision[0](),
        previewServices.projectIndexRevision[0](),
        build.state[0]().finishedAt
      ),
    captureRequest: () => {
      const owner = currentFeatureOwner(),
        index = languageService.captureIndex()
      if (!owner || !index) return null
      const currentRevision = () =>
        featureRevision(
          index.revision,
          previewServices.currentIndexRevision(),
          build.snapshot().finishedAt
        )
      const revision = currentRevision()
      const operation = captureProjectOperation(
        workspace.currentProject,
        documents,
        () => index.isCurrent() && currentFeatureOwner() === owner && currentRevision() === revision
      )
      return operation ? { owner, revision, isCurrent: operation.isCurrent } : null
    },
    ready: () => languageService.indexReady[0](),
    indexError: () => languageService.indexError(),
    importsState: () => previewServices.featureImportsState[0](),
    packRoots: () => packRoots[0](),
    listGroups: () => previewServices.requestFeatureGroups(),
    loadFeatureView: requestFeatureView,
    files: () => projectCommands.commandFiles[0](),
    filesLoading: () => projectCommands.commandFilesLoading[0](),
    filesError: () => projectCommands.commandFilesError[0](),
    refreshFiles: projectCommands.collectCommandFiles,
    isDirty: path => documents.hasDirtyResource(path),
    tabs: () => documents.tabs(),
    representedPaths: tab => documents.tabHost.representedPaths(tab),
    editors: fileOpeners.fileEditorChoices,
    beginNavigation: fileOpeners.beginForegroundOpen,
    openFile: async (path, groupId, isCurrent = () => true, relatedPaths, scope) => {
      const owner = currentFeatureOwner()
      const group = documents.groupStore.getGroup(groupId)
      const operation = captureProjectOperation(
        workspace.currentProject,
        documents,
        () =>
          currentFeatureOwner() === owner &&
          documents.groupStore.getGroup(groupId) === group &&
          isCurrent()
      )
      if (!owner || !group || !operation || !operation.isCurrent()) return null
      if (scope?.anchorTabId) {
        const target = documents.tabGroups.groupForTab(scope.anchorTabId)
        const ids = [
          ...new Set([
            scope.anchorTabId,
            ...(target?.recentTabIds ?? []),
            ...(target?.tabIds ?? []),
            ...documents.groupStore.listTabs().map(tab => tab.id)
          ])
        ]
        const choice = scope.editorType
          ? fileOpeners.fileEditorChoices(path).find(editor => editor.id === scope.editorType)
          : undefined
        const matches = (tab: import('~/workbench/editor/ideTabs').IdeTab) =>
          tab.kind !== 'agent' &&
          tab.kind !== 'diff' &&
          documents.tabHost.representedPaths(tab).some(source => sameDocumentPath(source, path)) &&
          (!scope.editorType || (!!choice && viewMatchesEditor(tab, choice)))
        const existing = scope.preferredTabId
          ? documents.tabs().find(tab => tab.id === scope.preferredTabId && matches(tab))
          : ids.flatMap(id => documents.groupStore.getTab(id) ?? []).find(matches)
        if (existing)
          return openTabGroupView(
            {
              documents,
              project: operation.project,
              isCurrent: operation.isCurrent,
              paneId: groupId,
              anchorTabId: scope.anchorTabId,
              activate: scope.activate
            },
            existing.id,
            path
          )
      }
      const tabId = await fileOpeners.openExplorerFileInGroup(
        path,
        groupId,
        operation.isCurrent,
        relatedPaths,
        { activate: scope?.activate, editorType: scope?.editorType }
      )
      if (!operation.isCurrent() || !tabId) return null
      if (scope?.anchorTabId) {
        const pane = documents.groupStore.listGroups().find(pane => pane.tabIds.includes(tabId))
        const currentGroup = documents.tabGroups.groupForTab(scope.anchorTabId)
        const existingGroup = documents.tabGroups.groupForTab(tabId)
        if (pane?.id !== groupId || (existingGroup && existingGroup !== currentGroup)) {
          return openTabGroupView(
            {
              documents,
              project: operation.project,
              isCurrent: operation.isCurrent,
              paneId: groupId,
              anchorTabId: scope.anchorTabId,
              activate: scope.activate
            },
            tabId,
            path
          )
        }
      }
      return tabId
    }
  })
  setContext(FeatureTabProjectKey, featureTabProject)
  const explorerFeatureGroups = useExplorerFeatureGroups({
    project: featureTabProject,
    documents,
    currentProject: workspace.currentProject,
    showEditor: () => panels.showPanel('editor'),
    reportError: (description, retry) => {
      toast.add({
        title: 'Could not open feature group',
        description,
        color: 'error',
        actions: [{ label: 'Retry', onClick: retry }]
      })
    },
    reportMissing: paths => {
      toast.add({
        title: 'Some feature files are not in this project',
        description: `${paths.length} unavailable: ${paths.join(', ')}`,
        color: 'warning'
      })
    }
  })
  let savedGroupOwner: {
    project: NonNullable<ReturnType<typeof workspace.currentProject>>
    controller: typeof documents.controller
    operation: NonNullable<ReturnType<typeof captureProjectOperation>>
  } | null = null
  const currentSavedGroupOwner = () => {
    const project = workspace.currentProject(),
      controller = documents.controller
    if (!project) return null
    if (
      savedGroupOwner?.project === project &&
      savedGroupOwner.controller === controller &&
      savedGroupOwner.operation.isCurrent()
    )
      return savedGroupOwner
    const operation = captureProjectOperation(workspace.currentProject, documents)
    return (savedGroupOwner = operation ? { project, controller, operation } : null)
  }
  const savedTabGroupOwner = createMemo(() => {
    workspace.project()
    documents.activationRevision()
    return currentSavedGroupOwner()
  })
  const savedTabGroups = useSavedTabGroups({
    owner: () => savedTabGroupOwner(),
    currentOwner: currentSavedGroupOwner,
    subscribeOwnerChange(listener) {
      const stopProject = workspace.subscribeProjectChange(listener),
        stopActivation = documents.subscribeActivation(listener)
      return () => {
        stopProject()
        stopActivation()
      }
    },
    currentSyncMode: () => preferenceSnapshot().savedTabGroupSync,
    projectKey: () => workspace.currentProject()?.locationKey ?? null,
    syncMode: () => idePrefs.savedTabGroupSync(),
    documents,
    io: () => {
      const owner = currentSavedGroupOwner()
      const operation = captureProjectOperation(
        workspace.currentProject,
        documents,
        () => currentSavedGroupOwner() === owner
      )
      if (!owner || !operation) return null
      return projectSavedTabGroupIo(operation, refreshGitStatusQuietly)
    },
    prepareView: (view, isCurrent, usedTabIds, savedGroupId) => {
      const project = workspace.project()
      return project
        ? prepareSavedTabView({ documents, project, isCurrent, usedTabIds, savedGroupId }, view)
        : Promise.resolve(null)
    }
  })
  setContext(SavedTabGroupsKey, savedTabGroups)
  // Editors mark lines changed against the git index from the same status the panels poll.
  setContext(
    GitChangesKey,
    useGitChangesSource({
      project: workspace.project,
      gitStatus,
      gitStatusByPath,
      refresh: fresh => refreshGitStatus({ fresh })
    })
  )
  // Hovering a texture path in a JSON editor previews the image.
  setContext(
    TexturePreviewKey,
    useTexturePreviews({ project: workspace.project, packRoots: packRoots[0] })
  )
  async function refreshConfiguredWorldRoots() {
    const opened = workspace.currentProject()
    if (!opened) {
      worldRoots[1](() => [DEFAULT_WORLD_DIRECTORY])
      return
    }
    const operation = captureProjectOperation(workspace.currentProject, documents)
    if (!operation) return
    try {
      const roots = await configuredWorldDirectories(operation.fs)
      if (operation.isCurrent()) worldRoots[1](() => roots)
    } catch (error) {
      if (operation.isCurrent()) throw error
    }
  }
  createEffect(
    () => (() => [workspace.project(), documents.activationRevision()] as const)(),
    (_nativeNext, _nativePrevious) => {
      untrack(() => {
        void refreshConfiguredWorldRoots().catch(error =>
          toast.add({
            title: 'Could not read the project’s world folders',
            description: hostErrorFromUnknown(error).message,
            color: 'error'
          })
        )
      })
    }
  )
  const textureCreation = useIdeTextureCreation({
    workspace,
    documents,
    publisher: {
      captureFileChangeNotifications,
      emitAssetChange,
      scheduleWatchBuild: build.scheduleWatchBuild,
      markProjectIndexDirty,
      refreshGitStatus: refreshGitStatusQuietly
    },
    resourcePackRoot: () => packRoots[0]().resourcePack ?? 'RP',
    openTexture: openTextureFile,
    toast
  })
  const textureSetupOpen = createSignal(false)
  const textureSetupKind = createSignal<'animation' | 'texture-set'>('texture-set')
  const textureSetupPath = createSignal('')
  const textureSetupWidth = createSignal(0)
  const textureSetupHeight = createSignal(0)
  function onTextureSetup(payload: {
    path: string
    kind: 'animation' | 'texture-set'
    width: number
    height: number
  }) {
    textureCreation.clearError()
    textureSetupPath[1](() => payload.path)
    textureSetupKind[1](() => payload.kind)
    textureSetupWidth[1](() => payload.width)
    textureSetupHeight[1](() => payload.height)
    textureSetupOpen[1](() => true)
  }
  async function onCreateTextureSetForExisting(maps: {
    normal: boolean
    heightmap: boolean
    mer: boolean
    mers: boolean
  }) {
    const operation = captureProjectOperation(workspace.currentProject, documents)
    if (!operation) return
    const created = await textureCreation.createTextureSetForExistingTexture({
      texturePath: textureSetupPath[0](),
      width: textureSetupWidth[0](),
      height: textureSetupHeight[0](),
      maps
    })
    if (created && operation.isCurrent()) {
      textureSetupOpen[1](() => false)
      explorerRevision[1](previous => previous + 1)
    }
  }
  async function onCreateAnimationForExisting(payload: {
    frameCount: number
    ticksPerFrame: number
  }) {
    const operation = captureProjectOperation(workspace.currentProject, documents)
    if (!operation) return
    const created = await textureCreation.createAnimationForExistingTexture({
      texturePath: textureSetupPath[0](),
      width: textureSetupWidth[0](),
      height: textureSetupHeight[0](),
      ...payload
    })
    if (created && operation.isCurrent()) {
      textureSetupOpen[1](() => false)
      explorerRevision[1](previous => previous + 1)
    }
  }
  const projectDocuments = useProjectDocumentServices({
    workspace,
    documents,
    openedFiles,
    external: openedFileServices,
    editor: editorRef[0],
    behaviorPackRoot: () => packRoots[0]().behaviorPack ?? 'BP',
    notifyWorkspaceFileChange,
    captureFileChangeNotifications,
    emitAssetChange,
    scheduleWatchBuild(path) {
      if (path === '.gitignore' || path?.endsWith('/.gitignore'))
        explorerRevision[1](previous => previous + 1)
      build.scheduleWatchBuild(path)
    },
    refreshGitStatus: refreshGitStatusQuietly,
    markProjectIndexDirty,
    refreshProjectContext,
    report: message => {
      toast.add(message)
    }
  })
  const {
    persistence,
    recovery,
    activation: initialRestore,
    onOverlay,
    onImageOverlay,
    saveText: saveTextThroughWorkspace,
    saveBytes: saveBytesThroughWorkspace,
    readExternalText: readExternalTextThroughWorkspace,
    readExternalBytes: readExternalBytesThroughWorkspace
  } = projectDocuments
  const {
    closeConfirmOpen,
    closeConfirmPayload,
    closeConfirmBusy,
    closeConfirmCount,
    closeConfirmFiles,
    onRequestClose,
    onRequestCloseMany,
    cancelCloseConfirm,
    onCloseConfirmOpenChange,
    saveAndCloseConfirm,
    discardAndCloseConfirm
  } = persistence
  // A running dedicated server follows saves like a com.mojang target with watch builds on.
  // Watch builds wait until the first Build has asked where to test, and a
  // browser has nothing for them to update.
  createEffect(
    () =>
      (idePrefs.watchBuilds() && !buildMethod.unanswered() && !buildMethod.exports()) ||
      bdsServer.running(),
    (_nativeNext, _nativePrevious) => {
      untrack(() => {
        const enabled = _nativeNext

        build.setWatchEnabled(enabled)
      })
    }
  )
  function onAppMenuOpen(groupId: string) {
    if (groupId === 'Build' || groupId === 'Run') void refreshDiscoveredWorlds()
  }
  function refreshWorldsOnWindowFocus() {
    void refreshDiscoveredWorlds()
  }
  let displayedProjectId: string | undefined
  createEffect(
    () => (() => workspace.project()?.id)(),
    (_nativeNext, _nativePrevious) => {
      untrack(() => {
        const id = _nativeNext

        if (id && id !== displayedProjectId) {
          writeStored(persistentStorage, 'salp-last-workspace-id', id)
          panels.onProjectOpened()
          onGitStatusChange(null)
          editorCursor[1](() => null)
          footerHints[1](() => [])
        }
        if (!id) {
          rememberedFilePath[1](() => null)
          panels.onProjectClosed()
          onGitStatusChange(null)
          editorCursor[1](() => null)
          footerHints[1](() => [])
        }
        displayedProjectId = id
      })
    },
    { defer: true }
  )
  const initialWorkspaceReady = initialRestore.ready
  createEffect(
    () => (() => workspace.error())(),
    (_nativeNext, _nativePrevious) => {
      untrack(() => {
        const message = _nativeNext

        if (!message) {
          return
        }
        toast.add({
          title: 'Workspace error',
          description: message,
          color: 'error',
          icon: 'i-lucide-alert-triangle'
        })
      })
    },
    { defer: true }
  )
  createEffect(
    () => (() => languageService.status[0]())(),
    (_nativeNext, _nativePrevious) => {
      untrack(() => {
        const status = _nativeNext
        const previous = _nativePrevious!

        if (status === 'error' && previous !== 'error') {
          toast.add({
            title: 'Language server unavailable',
            description: languageService.error[0]() ?? 'Editing continues without diagnostics.',
            color: 'warning',
            icon: 'i-lucide-message-circle-warning',
            actions: [
              {
                label: 'Restart',
                icon: 'i-lucide-rotate-cw',
                onClick: () => void restartLanguageServer()
              },
              { label: 'Show log', icon: 'i-lucide-scroll-text', onClick: showLanguageServerLog }
            ]
          })
        }
      })
    },
    { defer: true }
  )
  createEffect(
    () => (() => build.state[0]().phase)(),
    (_nativeNext, _nativePrevious) => {
      untrack(() => {
        const phase = _nativeNext

        if (phase === 'success') {
          toast.add({
            title: 'Build succeeded',
            color: 'success',
            icon: 'i-lucide-check'
          })
        } else if (phase === 'error') {
          toast.add({
            title: 'Build failed',
            description: build.state[0]().error ?? undefined,
            color: 'error',
            icon: 'i-lucide-alert-triangle'
          })
        }
      })
    },
    { defer: true }
  )
  function isMobileViewport() {
    return typeof window !== 'undefined' && window.matchMedia('(max-width: 1023px)').matches
  }
  function openConsole() {
    bottomPanel.selectTab('compiler')
    if (isMobileViewport()) {
      panels.showPanel('build')
    }
  }
  function showProblems() {
    bottomPanel.selectTab('problems')
    if (isMobileViewport()) {
      panels.showPanel('build')
    }
  }
  async function openProblem(path: string, line: number, column: number) {
    const operation = captureProjectOperation(workspace.currentProject, documents)
    if (!operation) return
    try {
      await operation.run(() =>
        fileOpeners.openFileLocation(path, line, column, operation.isCurrent)
      )
    } catch (error) {
      if (operation.isCurrent()) throw error
    }
  }
  function openProfileSettings() {
    settingsSection[1](() => 'build')
    settingsOpen[1](() => true)
  }
  function openServerSettings() {
    settingsSection[1](() => 'dedicated-server')
    settingsOpen[1](() => true)
  }
  function manageServerWorlds() {
    sidebarHost.showPane('worlds')
    void whenSettled(() => sidebarHostApi.requestFocus('worlds', 'server'))
  }
  function showServerPanel() {
    bottomPanel.selectTab('server')
    if (isMobileViewport()) {
      panels.showPanel('build')
    }
  }
  /** Switch the open project to the profile `name`, with the mode `config.json` gives it. */
  function selectProfile(name: string) {
    return sessionProfile.choose(name)
  }
  /** Save `config.json` rewritten by `edit`, as an editor save would. */
  async function editProjectConfig(edit: (source: string, config: unknown) => string) {
    const operation = captureProjectOperation(workspace.currentProject, documents)
    if (!operation) throw new Error('No project is open.')
    if (documents.getResource('config.json')?.dirty.value)
      throw new Error('config.json has unsaved changes. Save or revert them first.')
    const source = await operation.readText('config.json')
    const next = edit(source, await operation.run(() => parseJsonc(source)))
    if (next === source) return
    if (!(await operation.run(() => projectDocuments.saveText('config.json', next))))
      throw new Error('Could not save config.json.')
  }
  async function previewProjectConfig(edit: (source: string, config: unknown) => string) {
    const operation = captureProjectOperation(workspace.currentProject, documents)
    if (!operation) return []
    const source = await operation.readText('config.json')
    const next = edit(source, await operation.run(() => parseJsonc(source)))
    return (await operation.run(() => parseIdeProjectConfig(next))).profiles
  }
  /** The server and the debugger need a development build. */
  async function ensureDevelopmentProfile() {
    if (workspace.buildMode() !== 'debug') await selectProfile(DEFAULT_PROFILE)
  }
  async function launchDedicatedServer() {
    const operation = captureProjectOperation(workspace.currentProject, documents)
    if (!operation) return
    showServerPanel()
    if (!bdsServer.eulaAccepted()) return
    await ensureDevelopmentProfile()
    if (!operation.isCurrent()) return
    await editorRef[0]()?.saveAll()
    await build.runBuild()
    if (!operation.isCurrent()) return
    await bdsServer.start()
  }
  async function openMinecraftEula() {
    await openExternalUri('https://www.minecraft.net/eula')
  }
  /** macOS Privacy & Security → Local Network, where the dedicated server relay is allowed. */
  async function openLocalNetworkSettings() {
    await openExternalUri(
      'x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork'
    )
  }
  function showLanguageServerLog() {
    bottomPanel.selectTab('language')
    if (isMobileViewport()) {
      panels.showPanel('build')
    }
  }
  async function restartLanguageServer() {
    await languageService.restart()
  }
  async function copyLanguageServerReport() {
    const report = languageService.diagnosticsReport()
    try {
      await writeClipboardText(report)
      toast.add({
        title: 'Language server report copied',
        color: 'success',
        icon: 'i-lucide-clipboard-check'
      })
    } catch (cause) {
      toast.add({
        title: 'Could not copy the report',
        description: cause instanceof Error ? cause.message : String(cause),
        color: 'error',
        icon: 'i-lucide-alert-triangle'
      })
    }
  }
  function selectBottomTab(id: string) {
    bottomPanel.selectTab(id)
    if (id === 'terminal') {
      void terminal.ensureSession()
    }
  }
  function toggleConsole() {
    if (isMobileViewport()) {
      if (panels.activePanel() === 'build') {
        panels.showPanel('editor')
        return
      }
      openConsole()
      return
    }

    if (buildPanel.open()) {
      buildPanel.collapse()
      panelMaximized[1](() => false)
      if (panels.activePanel() === 'build') {
        panels.showPanel('editor')
      }
      return
    }
    // Reopen on the last used tab, like VS Code.
    bottomPanel.expand()
  }
  const projectIcons = useProjectPackIcons({
    projects: workspace.catalogProjects,
    catalogBusy: workspace.catalogBusy,
    current: workspace.project,
    assetChanges: previewServices.assetChanges,
    fileSystem: workspace.catalogProjectFileSystem
  })
  function showLibrary() {
    showMobilePanel('library')
  }
  function showMobilePanel(id: ContentPanelId) {
    if (id === 'build') {
      openConsole()
      return
    }
    if (id === 'library') {
      panels.hideSidebarForLibrary()
      panels.showPanel('library')
      return
    }
    if (id === 'editor') {
      panels.showPanel('editor')
      return
    }
    // Sidebar panes: explorer / worlds
    openSidebarPane(id)
  }
  async function openTextureFile(
    path: string,
    options?: { split?: boolean; textureSetPath?: string | null }
  ) {
    return fileOpeners.openWith('image', path, options)
  }
  function revealExplorerPath(path: string) {
    sidebarHost.revealInExplorer(path)
  }
  async function openDialogueFile(path: string) {
    return fileOpeners.openWith('dialogue', path)
  }
  async function openContributedEditor(request: {
    openerId: string
    path: string
    split?: boolean
    options?: ContributedFileOpenOptions
  }) {
    return fileOpeners.openWith(request.openerId, request.path, {
      ...request.options,
      split: request.split
    })
  }
  async function openStructureFile(path: string, mode: 'preview' | 'edit') {
    return fileOpeners.openWith(`structure-${mode}`, path, { preview: mode !== 'edit' })
  }
  function openWorldPreviewFile(path: string) {
    return fileOpeners.openWorldPreviewFile(path)
  }
  async function openExplorerFileAsText(
    path: string,
    options?: {
      preview?: boolean
      beside?: { groupId: string; side: 'before' | 'after' }
    }
  ) {
    return fileOpeners.openExplorerFileAsText(path, options)
  }
  async function openSource(
    path: string,
    { position, ...options }: { preview?: boolean; position?: SourcePosition } = {}
  ) {
    await openExplorerFileAsText(path, options)
    const tab = documents.groupStore.getActiveTab()
    if (!position || !tab) return
    const { line, character } = position
    // In that tab, because the file may open somewhere else by default.
    await fileOpeners.openFileLocation(path, line + 1, character + 1, undefined, false, tab.id)
  }
  async function openExplorerFile(
    path: string,
    options?: {
      preview?: boolean
      beside?: { groupId: string; side: 'before' | 'after' }
      forceText?: boolean
      preserveFocus?: boolean
    }
  ) {
    return fileOpeners.openExplorerFile(path, options)
  }
  /** Every view that shows features shares these thumbnails (see `featureThumbnails`). */
  const featureThumbnails = createFeatureThumbnails({
    context: () => projectModelPreviewContext(),
    release: previewRelease,
    drawers: featureThumbnailDrawers,
    decode: decodeImageBytes,
    encodePng: imageDataToPngBytes,
    store: appThumbnailStore() ?? undefined
  })
  onCleanup(
    previewServices.assetChanges.subscribe(change => featureThumbnails.invalidate([change.path]))
  )
  const featureStudio = useFeatureStudioWiring({
    workspace,
    documents,
    build,
    captureFileChangeNotifications,
    emitAssetChange,
    markProjectIndexDirty,
    refreshGitStatus: refreshGitStatusQuietly,
    packRoots: packRoots[0],
    projectNamespace: projectNamespace[0],
    openExplorerFile: path => openExplorerFile(path),
    openExplorerFileFromEditor,
    showEditor: () => panels.showPanel('editor'),
    toast,
    projectFeatureGroup: requestFeatureGroupFor,
    projectFeatureCatalog: kind => previewServices.requestFeatureCatalog(kind),
    listFiles: opened => previewServices.listProjectFilesCached(opened),
    fileType: path => resolveProjectFileIcon(path).fileTypeId ?? null,
    thumbnails: featureThumbnails,
    generators: featureGenerators,
    preview: { context: () => projectModelPreviewContext(), drawers: featureThumbnailDrawers },
    indexRevision: () =>
      `${languageService.indexRevision[0]()}:${previewServices.projectIndexRevision[0]()}`,
    created: () => explorerRevision[1](previous => previous + 1)
  })
  const vanillaImport = useVanillaImport({
    currentProject: workspace.currentProject,
    documents,
    packRoots: packRoots[0],
    captureFileChangeNotifications,
    emitAssetChange,
    scheduleWatchBuild: build.scheduleWatchBuild,
    markProjectIndexDirty,
    refreshGitStatus: refreshGitStatusQuietly,
    toast,
    imported: paths => {
      explorerRevision[1](previous => previous + 1)
      if (paths[0]) sidebarHostApi.host.revealInExplorer(paths[0])
    }
  })
  const vanillaResources = useVanillaResources({
    reviewFiles: vanillaImport.reviewFiles,
    currentProject: workspace.currentProject,
    documents,
    packRoots: packRoots[0],
    captureFileChangeNotifications,
    emitAssetChange,
    scheduleWatchBuild: build.scheduleWatchBuild,
    markProjectIndexDirty,
    refreshGitStatus: refreshGitStatusQuietly,
    toast,
    open: (path, signal) =>
      fileOpeners.openExplorerFile(path, { preview: false, isCurrent: () => !signal?.aborted }),
    imported: () => {
      explorerRevision[1](previous => previous + 1)
    }
  })
  function openExplorerFileFromEditor(
    payload:
      | {
          path: string
          preview?: boolean
          targetGroupId?: string
          beside?: { groupId: string; side: 'before' | 'after' }
        }
      | string
  ) {
    return fileOpeners.openExplorerFileFromEditor(payload)
  }
  async function openDiagnostic(
    diagnostic: import('@salpland/ide-runtime/protocol').SalpDiagnostic
  ) {
    return fileOpeners.openDiagnostic(diagnostic)
  }
  function isEditableTarget(target: EventTarget | null): boolean {
    return isUiInputTarget(target) || isContentEditableTarget(target)
  }
  function isFocusedEditorTarget(target?: EventTarget | null): boolean {
    if (typeof document === 'undefined' || typeof Element === 'undefined') {
      return false
    }
    const element = target instanceof Element ? target : document.activeElement
    const group = element?.closest<HTMLElement>('[data-salp-editor-group]')
    return group?.dataset.salpEditorGroup === documents.focusedGroupId()
  }
  const fileIntake = useIdeFileIntake({
    workspace,
    documents,
    files: openedFiles,
    toast,
    initialWorkspaceReady,
    packRoots: () => packRoots[0](),
    open: (path, placement) =>
      fileOpeners.openExplorerFile(path, {
        preview: false,
        ...(placement?.mode === 'open'
          ? { targetGroupId: placement.groupId }
          : placement
            ? { beside: { groupId: placement.groupId, side: placement.mode } }
            : {})
      }),
    withDirtyGuard,
    changed: notifyWorkspaceFileChange,
    async refresh() {
      markProjectIndexDirty()
      explorerRevision[1](previous => previous + 1)
      await refreshProjectContext()
      void refreshGitStatusQuietly()
    }
  })
  const clipboardTarget = createSignal<SidebarClipboardTarget | null>(null, {
    // Menus depend only on availability; the commands read the current rows themselves.
    equals: (previous, next) =>
      previous?.canCopy === next?.canCopy && previous?.canPaste === next?.canPaste
  })
  // A hidden Explorer stays mounted and loses focus without a focus event, so it cannot let go itself.
  const explorerShown = () =>
    mobileViewport[0]()
      ? mobileSidebarPaneId() === 'explorer'
      : desktopSidebarPaneId() === 'explorer' || desktopSecondaryPaneId() === 'explorer'
  /** Created below; its commands join the registry then. */
  const agentCommands = createSignal<IdeAction[]>([], { ownedWrite: true })
  const { ideActions, actionContext } = useIdeAppActions({
    agentActions: agentCommands[0],
    clipboardTarget: () => (explorerShown() ? clipboardTarget[0]() : null),
    navigation: fileOpeners.navigation,
    workspace,
    hasEditor,
    openFiles: () => fileIntake.pick(),
    importFiles: () => fileIntake.pickImport(),
    workspaceHistory: direction =>
      documents.controller.ownsHistory(direction, activeFilePath())
        ? documents.controller
        : undefined,
    editor: editorRef[0],
    focusedGroupId: documents.focusedGroupId,
    dirtyCount,
    // What an action asks an editor, such as whether it can undo, changes with one of these.
    editorRevision: () => documents.tabState.revision() + documents.historyRevision(),
    discoveredWorlds: discoveredWorlds[0],
    toast,
    withDirtyGuard,
    openProjectCreation,
    toggleSidebarPane: focusOrToggleSidebarPane,
    sidebarContent: panels.sidebarContent,
    isSidebarPaneActive: panels.isPaneVisible,
    toggleSidebar,
    toggleSecondarySidebar,
    openRecentProject,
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
        // Picking a profile answers where to test, so Build doesn't ask again.
        updatePreference('askBuildProfile', false)
      },
      edit: openProfileSettings
    },
    lint: {
      runCi: createLocalCi({
        capture: () => captureProjectOperation(workspace.currentProject, documents),
        request: async rootPath =>
          (await import('@salpland/ide-runtime/local-ci')).runLocalCi(rootPath),
        dirtyCount,
        toast,
        openFile: (path, line = 0, column = 0) => openProblem(path, line + 1, column + 1),
        showFiles: () => revealInFileManager('target/ci')
      }),
      run: async () => {
        const operation = captureProjectOperation(workspace.currentProject, documents)
        if (!operation) return
        showProblems()
        const report = await projectLint.run()
        if (!operation.isCurrent()) return
        if (!report && projectLint.error[0]()) {
          toast.add({
            title: 'Check failed',
            description: projectLint.error[0]() ?? undefined,
            color: 'error'
          })
        }
      },
      fixAll: async () => {
        const operation = captureProjectOperation(workspace.currentProject, documents)
        if (!operation) return
        let fixed: number
        try {
          fixed = await projectLint.fixAll()
          if (!operation.isCurrent()) return
        } catch (cause) {
          if (!operation.isCurrent()) return
          toast.add({
            title: 'Could not apply fixes',
            description: cause instanceof Error ? cause.message : String(cause),
            color: 'error'
          })
          return
        }
        if (projectLint.error[0]()) {
          toast.add({
            title: 'Check failed',
            description: projectLint.error[0]() ?? undefined,
            color: 'error'
          })
        } else {
          toast.add(
            fixed
              ? {
                  title: `Fixed ${fixed} problem${fixed === 1 ? '' : 's'}`,
                  description: 'Changes are unsaved — review them in the editor and save.',
                  color: 'success',
                  icon: 'i-lucide-wand-sparkles'
                }
              : { title: 'No automatic fixes available', color: 'neutral' }
          )
        }
      }
    },
    dedicatedServer: {
      available: bdsServer.available,
      running: bdsServer.active,
      launch: launchDedicatedServer,
      stop: () => void bdsServer.stop(),
      restart: () => void bdsServer.restart(),
      showOptions: openServerSettings
    },
    debuggerActions: () =>
      scriptDebuggerActions(
        scriptDebugger,
        async () => {
          showDebugger()
          if (scriptDebugger.status() === 'idle') await scriptDebugger.start()
        },
        { connected: liveReload.connected, reloadScripts: () => void liveReload.reload('reload') }
      ),
    newFile: () => sidebarHostApi.requestCreate('file'),
    findInFiles: () => sidebarHostApi.focusSearch({ seed: selectionSearchSeed() }),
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
    templateWorlds: templateWorlds[0],
    worldDiscovery: worldDiscovery[0],
    exportTemplateAction,
    exportWorldAction,
    importPackAction,
    refreshProjectContext,
    openFeatureStudio: kind => featureStudio.open({ kind }),
    settingsOpen,
    openAbout: () => aboutOpen[1](true),
    minecraftSync,
    startGuidedTour: id => runWithOwner(null, () => guidedTour[1](() => ({ id, step: 0 })))
  })
  /** Whether application shortcuts apply to a key pressed on this target. */
  function acceptsAppShortcut(event: KeyboardEvent): boolean {
    // A form control keeps the keys that may edit its text and leaves the rest to the app.
    // Contenteditable surfaces intentionally remain eligible for editor-local handling below.
    if (isUiInputTarget(event.target))
      return (
        (event.metaKey || event.ctrlKey) &&
        (event.shiftKey ? /^[a-uw-y]$/i : /^p$/i).test(event.key)
      )
    const isMinecraftLaunchKey =
      event.key.toLowerCase() === 'f5' &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.shiftKey &&
      !event.altKey
    if (isEditableTarget(event.target) && !isMinecraftLaunchKey) {
      const el = event.target as HTMLElement
      // Every text-editing surface owns its native undo/redo. The code
      // editor has its own history and ordinary inputs/textareas use the browser
      // history; neither should fall through to the active visual editor.
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'z') {
        return false
      }
      if (!el.closest('.salp-code') && !(event.metaKey || event.ctrlKey)) {
        return false
      }
      if (!(event.metaKey || event.ctrlKey)) {
        return false
      }
    }
    return true
  }
  // Read once per change: a focused editor asks on every keystroke.
  let editorTargets: readonly KeybindTarget[] | undefined
  const stopEditorTargets = onKeybindChange(() => {
    editorTargets = undefined
  })
  const chords = createKeybindChords((event, pressed) => {
    const target = event.target instanceof Element ? event.target : null
    // The editor's text comes first, as with single strokes; its panels run no editor commands.
    const inEditor = target?.closest('.salp-code-content')
      ? (editorTargets ??= editorKeybindTargets())
      : []
    // Typing ends here.
    if (!pressed.first && !acceptsAppShortcut(event)) return inEditor
    const inApp = ideActions.keybindTargets(event, pressed, {
      editorFocused: isFocusedEditorTarget(target)
    })
    return inApp.length ? [...inEditor, ...inApp] : inEditor
  })
  let stopChords: (() => void) | undefined
  async function onKeydown(event: KeyboardEvent) {
    // The code editor must handle undo/redo and its other shortcuts before the application registry sees them.
    if (event.defaultPrevented || !acceptsAppShortcut(event)) return
    await ideActions.handleKeydown(event, {
      editorFocused: isFocusedEditorTarget(event.target)
    })
  }
  /** Auto save follows focus leaving the whole app, never in-app focus moves, so formatting never runs mid-edit. */
  const autoSaveOnBlur = () => {
    if (preferenceSnapshot().autoSave === 'focusChange' && dirtyCount() > 0) void saveAllDirty()
  }
  const onLocationMouse = locationMouseNavigation(
    fileOpeners.navigation,
    target =>
      target instanceof Element &&
      !!target.closest('[data-salp-workbench]') &&
      !isUiInputTarget(target)
  )
  onSettled(() => {
    window.addEventListener('mousedown', onLocationMouse, true)
    window.addEventListener('auxclick', onLocationMouse, true)
    stopChords = chords.listen()
    window.addEventListener('keydown', onKeydown)
    window.addEventListener('focus', refreshWorldsOnWindowFocus)
    window.addEventListener('blur', autoSaveOnBlur)
    window.addEventListener('focus', refreshGitStatusOnWindowFocus)
    window.addEventListener('resize', updateMobileViewport)
    document.addEventListener('visibilitychange', refreshGitStatusOnVisibilityChange)
    if (workspace.runtimeKind() === 'tauri') {
      void import('@tauri-apps/api/event')
        .then(async ({ listen }) => {
          const {
            ensureNativeProtocol,
            setNativeCloseReady,
            setNativeWindowVisible,
            resolveNativeClose,
            checkNativeUpdate,
            checkNativeVersion,
            downloadNativeUpdate,
            installNativeUpdate,
            NATIVE_MENU_ACTION_EVENT,
            NATIVE_CLOSE_REQUESTED_EVENT
          } = await import('@salpland/ide-runtime/desktop')
          await ensureNativeProtocol([])
          const requestClose = createNativeCloseHandler({
            async flush() {
              await Promise.all(documents.tabs().map(tab => editorRef[0]()?.flushTab?.(tab.id)))
              await documents.controller.flush()
            },
            confirm: () =>
              dirtyGuard.confirmLeave(
                'Quit Salp IDE',
                'Save your changes before quitting?',
                saveAllDirty
              ),
            setVisible: setNativeWindowVisible,
            async close() {
              await workspace.clear()
              await languageService.disconnect()
            },
            reply: allowExit => resolveNativeClose(allowExit),
            reportError: cause =>
              toast.add({
                title: 'Could not close Salp IDE',
                description: String(cause),
                color: 'error'
              })
          })
          const stopMenu = await listen<string>(NATIVE_MENU_ACTION_EVENT, ({ payload }) => {
            chords.cancel()
            void ideActions.run(payload, {
              editorFocused: isFocusedEditorTarget()
            })
          })
          const stopClose = await listen(NATIVE_CLOSE_REQUESTED_EVENT, () => {
            void requestClose()
          }).catch(cause => {
            stopMenu()
            throw cause
          })
          if (nativeListenersDisposed) {
            stopMenu()
            stopClose()
            return
          }
          stopNativeMenu = stopMenu
          stopNativeClose = stopClose
          await setNativeCloseReady(true)
          if (nativeListenersDisposed) await setNativeCloseReady(false)
          else {
            const updater = createNativeUpdater({
              check: checkNativeUpdate,
              checkVersion: checkNativeVersion,
              download: downloadNativeUpdate,
              install: installNativeUpdate,
              async prepareRestart() {
                const approved = await dirtyGuard.confirmLeave(
                  'Update Salp IDE',
                  'Save your changes before restarting?',
                  saveAllDirty
                )
                if (!approved) return false
                await Promise.all(documents.tabs().map(tab => editorRef[0]()?.flushTab?.(tab.id)))
                await documents.controller.flush()
                return true
              },
              toast,
              tasks: taskProgress
            })
            const unprovide = provideNativeUpdater(updater)
            const unsubscribe = subscribePreferences((values, changed) => {
              if (changed === 'updateChannel') void updater.check(values.updateChannel)
            })
            let updateCheckTimer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
              updateCheckTimer = undefined
              if (!nativeListenersDisposed) void updater.check(preferenceSnapshot().updateChannel)
            }, 5000)
            stopUpdateChannel = () => {
              if (updateCheckTimer !== undefined) {
                clearTimeout(updateCheckTimer)
                updateCheckTimer = undefined
              }
              unsubscribe()
              unprovide()
            }
          }
        })
        .catch(cause => {
          console.error('[salp] Failed to subscribe to native menu actions.', cause)
        })
    }
  })
  onCleanup(() => {
    nativeListenersDisposed = true
    fileOpeners.navigation.dispose()
    window.removeEventListener('mousedown', onLocationMouse, true)
    window.removeEventListener('auxclick', onLocationMouse, true)
    stopChords?.()
    stopEditorTargets()
    window.removeEventListener('keydown', onKeydown)
    window.removeEventListener('focus', refreshWorldsOnWindowFocus)
    window.removeEventListener('blur', autoSaveOnBlur)
    window.removeEventListener('focus', refreshGitStatusOnWindowFocus)
    window.removeEventListener('resize', updateMobileViewport)
    document.removeEventListener('visibilitychange', refreshGitStatusOnVisibilityChange)
    stopGitStatusPolling()
    stopUpdateChannel?.()
    // A document that is unloading cancels IPC, so these would only log errors.
    const unloading = isPageUnloading()
    if (!unloading) {
      stopNativeMenu?.()
      stopNativeClose?.()
    }
    if (workspace.runtimeKind() === 'tauri' && !unloading) {
      void import('@salpland/ide-runtime/desktop')
        .then(({ setNativeCloseReady }) => setNativeCloseReady(false))
        .catch(() => undefined)
    }
    if (!unloading)
      void languageService
        .disconnect()
        .catch(cause => console.error('[salp-lsp] disposal failed', cause))
  })
  const libraryVisible = createMemo(
    () => !initialRestore.pending() && (!hasEditor() || panels.activePanel() === 'library')
  )
  const navigationActions = (mobile = false) =>
    sidebarActions({
      toggle: toggleSidebarPane,
      isActive: id => (mobile ? panels.activePanel() === id : panels.isPaneVisible(id))
    })
  const runNavigationAction = (id: string) => {
    // Activity-rail clicks toggle like VS Code; keyboard shortcuts go through
    // the registry and focus the pane instead (see focusOrToggleSidebarPane).
    const pane = id.startsWith('work.') ? id.slice(5) : ''
    if (isSidebarPaneId(pane)) {
      if (mobileViewport[0]() && panels.activePanel() !== pane) openSidebarPane(pane)
      else toggleSidebarPane(pane)
      return
    }
    void ideActions.run(id)
  }
  const sidebarBadge = (id: SidebarPaneId) => {
    if (id === 'explorer') return dirtyCount()
    const git = id === 'sourceControl' ? gitStatus() : undefined
    return git?.supported ? git.entries.length : 0
  }
  const libraryNavigationItem: IdeNavigationItem = {
    id: 'library',
    label: 'Library',
    icon: 'i-lucide-library',
    disabled: false,
    get active() {
      return panels.activePanel() === 'library' || !hasEditor()
    },
    onSelect: () => showMobilePanel('library')
  }
  const editorNavigationItem: IdeNavigationItem = {
    id: 'editor',
    label: 'Editor',
    icon: 'i-lucide-file-code',
    get active() {
      return panels.activePanel() === 'editor'
    },
    disabled: false,
    onSelect: () => showMobilePanel('editor')
  }
  const showsLooseFiles = createMemo(() => shownLooseFiles().size > 0)
  // The items follow what they show themselves; only panes that come, go or move rebuild a list.
  const sidebarPrimaryItems = createMemo(() => [
    libraryNavigationItem,
    ...(showsLooseFiles() ? [editorNavigationItem] : []),
    ...sidebarNavigationItems({
      mobile: false,
      context: actionContext(),
      actions: navigationActions(),
      run: runNavigationAction,
      badge: sidebarBadge,
      regions: panels.regionViews(),
      move: panels.movePane
    })
  ])
  const sidebarFooterItems = createMemo(() =>
    ['work.settings'].flatMap(id => {
      const action = ideActions.registry.get(id)
      return action ? [navigationActionItem(action, actionContext(), runNavigationAction)] : []
    })
  )
  const mobileTabItems = createMemo(() =>
    mobileNavigationItems({
      sidebars: sidebarNavigationItems({
        mobile: true,
        context: actionContext(),
        actions: navigationActions(true),
        run: runNavigationAction,
        badge: sidebarBadge
      }),
      activePanel: panels.activePanel,
      hasEditor,
      select: showMobilePanel
    })
  )
  async function removeCatalogGuarded(id: string, deleteFiles: boolean) {
    await withDirtyGuard(() => workspace.removeFromCatalog(id, deleteFiles))
  }
  function resolveDirtyGuard(action: 'save' | 'discard' | 'cancel') {
    dirtyGuard.currentRequest()?.resolve(action)
  }
  function onOpenCreateTexture(target: TextureCreateDraft) {
    textureCreation.clearError()
    createTextureTarget[1](() => target)
    createTextureOpen[1](() => true)
  }
  function onOpenCreateStructure(directory: string, name?: string) {
    voxelCreation.structure.show(directory, name)
  }
  /** Server worlds are created by the dedicated server manager, not in project folders. */
  async function createServerWorld(input: WorldCreateInput) {
    const projectPath =
      workspace.project()?.origin === 'native' ? workspace.project()!.locationKey : null
    if (!projectPath) return false
    const kind = input.generator === 'superflat' ? 'flat' : input.generator
    return voxelCreation.world.run(async () => {
      const { nativeBdsServer } = await import('@salpland/ide-runtime/desktop')
      await nativeBdsServer.createWorld(projectPath, input.name, kind)
      voxelCreation.world.setOpen(false)
      explorerRevision[1](previous => previous + 1)
      void bdsServer.refreshDetails()
    })
  }
  function onOpenCreateWorld(directory: string) {
    voxelCreation.world.show(directory || worldRoots[0]()[0] || DEFAULT_WORLD_DIRECTORY)
  }
  async function onCreateTexture(input: TextureCreateInput) {
    const operation = captureProjectOperation(workspace.currentProject, documents)
    if (!operation) return
    const created = await textureCreation.createTexture(
      input,
      projectNamespace[0](),
      workspace.project()?.name
    )
    if (created && operation.isCurrent()) {
      createTextureOpen[1](() => false)
      explorerRevision[1](previous => previous + 1)
    }
  }
  const { applyExplorerMutation, applyUserMutation, onExplorerMutated } = useIdeFileMutations({
    workspace,
    documents,
    build,
    captureFileChangeNotifications,
    updateFileReferences: languageService.updateFileReferences,
    markProjectIndexDirty,
    refreshGitStatusQuietly,
    toast
  })
  const voxelCreation = useIdeVoxelCreation({
    project: workspace.project,
    documents,
    behaviorRoot: () => packRoots[0]().behaviorPack ?? 'BP',
    worldRoots: () => worldRoots[0](),
    refreshProjectContext,
    refreshWorldRoots: refreshConfiguredWorldRoots,
    publisher: {
      captureFileChangeNotifications,
      emitAssetChange,
      scheduleWatchBuild: build.scheduleWatchBuild,
      markProjectIndexDirty,
      refreshGitStatus: refreshGitStatusQuietly
    },
    onCreated() {
      markProjectIndexDirty()
      explorerRevision[1](previous => previous + 1)
    },
    openStructure: openStructureFile,
    openWorld: openWorldPreviewFile,
    onError: (title, description) => toast.add({ title, description, color: 'error' })
  })

  /** Explorer "Open With…" ids → the shell's opener entry points. */
  function openSidebarFileWith(openerId: string, path: string) {
    switch (openerId) {
      case 'text':
        return openExplorerFileAsText(path, { preview: false })
      case 'dialogue':
        return openDialogueFile(path)
      case 'structure-preview':
        return fileOpeners.openWith('structure-preview', path, { preview: true })
      case 'structure-edit':
        return fileOpeners.openWith('structure-edit', path, { preview: false })
      case 'image':
        return openTextureFile(path, { split: true })
      default:
        return fileOpeners.openWith(openerId, path)
    }
  }
  const extensionProjectFiles = useExtensionProjectFiles({
    icon: resolveProjectFileIcon,
    currentProject: workspace.currentProject,
    documents,
    captureFileChangeNotifications,
    emitAssetChange,
    scheduleWatchBuild: build.scheduleWatchBuild,
    markProjectIndexDirty,
    refreshGitStatus: refreshGitStatusQuietly,
    remove: (path, isCurrent) => applyExplorerMutation({ kind: 'delete', path, isCurrent }),
    open: async (path, { with: opener, at }) => {
      if (opener) await openSidebarFileWith(opener, path)
      else if (at) await fileOpeners.openFileLocation(path, at.line + 1, at.character + 1)
      else await openExplorerFile(path, { preview: false })
    },
    imported: () => {
      explorerRevision[1](previous => previous + 1)
    }
  })
  /** Single-line editor selection used to seed "Find in Files". */
  function selectionSearchSeed(): string | null {
    const text = typeof document === 'undefined' ? '' : (document.getSelection()?.toString() ?? '')
    return text && !text.includes('\n') && text.length <= 200 ? text : null
  }
  function sidebarHasFocus(id: SidebarPaneId) {
    if (typeof document === 'undefined') return false
    return (
      document.activeElement
        ?.closest('[data-salp-sidebar]')
        ?.getAttribute('data-salp-sidebar-pane') === id
    )
  }
  /** Keyboard shortcut behaviour: focus the pane, or hide it when it already has focus. */
  function focusOrToggleSidebarPane(id: SidebarPaneId) {
    if (panels.isPaneVisible(id) && sidebarHasFocus(id)) {
      toggleSidebarPane(id)
      return
    }
    openSidebarPane(id)
    void whenSettled(() => sidebarHostApi.requestFocus(id))
  }
  const unusedFiles = useUnusedFiles({
    enabled: () => preferenceSnapshot().explorerUnusedHints,
    project: () => workspace.currentProject(),
    revision: () => [
      languageService.indexReady[0](),
      languageService.indexRevision[0](),
      languageService.builtRevision[0](),
      previewServices.projectIndexRevision[0]()
    ],
    request: previewServices.requestUnusedFiles
  })
  const sidebarHostApi = useIdeSidebarHost({
    featureGroups: explorerFeatureGroups,
    duplicateFeature: featureStudio.duplicate,
    vanillaImport,
    project: workspace.project,
    currentProject: workspace.currentProject,
    subscribeProjectChange: workspace.subscribeProjectChange,
    runtimeKind: workspace.runtimeKind,
    documents,
    activePath: activeFilePath,
    packRoots: packRoots[0],
    worldRoots: worldRoots[0],
    refreshRevision: explorerRevision[0],
    problems: problemSummaryByPath,
    unusedFiles,
    gitStatus,
    gitStatusByPath,
    extensionHost: extensions,
    searchLoading,
    searchError,
    searchMatches,
    clearSearch: projectCommands.clearProjectSearch,
    listProjectFiles: projectFileList,
    resolveFileIcon: resolveProjectFileIcon,
    openFile: (path, options) => openExplorerFile(path, options),
    importFiles: fileIntake.importFiles,
    pickImportFiles: fileIntake.pickImport,
    openWith: openSidebarFileWith,
    setClipboardTarget: target => clipboardTarget[1](() => target),
    revealPathInEditor: (path, line, column) => editorRef[0]()?.revealPath?.(path, line, column),
    showPane: id => {
      if (mobileViewport[0]()) showMobilePanel(id)
      else openSidebarPane(id)
    },
    showEditor: () => panels.showPanel('editor'),
    requestClose: payloads => onRequestCloseMany(payloads),
    applyMutation: payload => applyUserMutation(payload),
    notifyMutation: payload => onExplorerMutated(payload),
    revealInFileManager,
    revealNativePath,
    createTexture: target => onOpenCreateTexture(target),
    createStructure: (directory, name) => onOpenCreateStructure(directory, name),
    createJigsaw: voxelCreation.jigsaw.show,
    createWorld: directory => onOpenCreateWorld(directory),
    createServerWorld: () => voxelCreation.world.showServer(),
    openServerPanel: showServerPanel,
    previewWorld: path => openWorldPreviewFile(path),
    exportWorldTemplate: exportTemplateAction,
    exportWorld: exportWorldAction,
    refreshGitStatus,
    setGitStatus: onGitStatusChange,
    openDiff: openGitDiff,
    worktreeChanged: onGitWorktreeChanged,
    withDirtyGuard,
    find: query => onProjectSearch(query),
    replace: (query, replacement, paths) => onProjectReplace(query, replacement, paths)
  })
  const sidebarHost = sidebarHostApi.host
  const agentWorkspace = createIdeAgentWorkspace({
    captureOperation: ownsRequest =>
      captureProjectOperation(workspace.currentProject, documents, ownsRequest),
    documents,
    sidebarHost,
    languageService,
    listProjectFiles: opened => previewServices.listProjectFilesCached(opened),
    findProjectMatches: projectCommands.findProjectMatches,
    featurePlanner: featureStudio.planner
  })
  const agentController = createAgentController(
    sidebarHost,
    {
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
    },
    agentWorkspace
  )
  const threadCommands = agentActions(agentController)
  createEffect(draftTestActions(agentController), tests => {
    agentCommands[1]([...threadCommands, ...tests])
  })
  setContext(AgentControllerKey, agentController)
  onCleanup(() => agentController.stop())
  /** Panel tabs decorated with live counts and activity. */
  const panelTabs = createMemo<BottomPanelDescriptor[]>(() => {
    const { errors, warnings, infos } = projectDiagnostics.counts()
    const phase = build.state[0]().phase
    const sessions = terminal.sessions[0]().length
    const lsp = languageService.status[0]()
    return bottomPanel.available().map((tab): BottomPanelDescriptor => {
      switch (tab.id) {
        case 'compiler':
          return {
            ...tab,
            status:
              phase === 'building' || phase === 'saving'
                ? 'busy'
                : phase === 'error'
                  ? 'error'
                  : phase === 'success'
                    ? 'success'
                    : null
          }
        case 'problems':
          return {
            ...tab,
            badge: errors + warnings + infos,
            badgeColor: errors ? 'error' : warnings ? 'warning' : 'neutral'
          }
        case 'terminal':
          return { ...tab, badge: sessions > 1 ? sessions : undefined }
        case 'language':
          return {
            ...tab,
            status:
              lsp === 'error'
                ? 'error'
                : lsp === 'connecting' || lsp === 'recovering'
                  ? 'busy'
                  : null
          }
        case 'server': {
          const server = bdsServer.status[0]()?.state
          return {
            ...tab,
            status:
              server === 'running'
                ? 'success'
                : server === 'failed'
                  ? 'error'
                  : server === 'installing' || server === 'starting' || server === 'stopping'
                    ? 'busy'
                    : null
          }
        }
        case 'debugger': {
          const debug = scriptDebugger.status()
          return {
            ...tab,
            status:
              debug === 'paused'
                ? 'warning'
                : debug === 'running'
                  ? 'success'
                  : debug === 'idle'
                    ? null
                    : 'busy'
          }
        }
        default:
          return tab
      }
    })
  })
  const panelHost = useIdePanelHost({
    projectOpen: hasProject,
    terminalAvailable: createMemo(
      () => workspace.runtimeKind() === 'tauri' && workspace.project()?.origin === 'native'
    ),
    dirtyCount,
    buildProfile: workspace.buildProfile,
    buildProfiles: projectCommands.buildProfiles,
    buildDownloads: buildMethod.exports,
    setBuildProfile: name => selectProfile(name),
    build,
    terminal,
    languageService,
    projectDiagnostics,
    contentLog,
    server: bdsServer,
    openEula: openMinecraftEula,
    openLocalNetworkSettings: openLocalNetworkSettings,
    openServerSettings,
    manageServerWorlds,
    resolveFileIcon: resolveProjectFileIcon,
    openFile: (path, line, column) =>
      line == null
        ? openExplorerFile(path, { preview: false })
        : openProblem(path, line, column ?? 1),
    revealInExplorer: path => sidebarHost.revealInExplorer(path),
    applyLintFix: async (diagnostic, title) => {
      const operation = captureProjectOperation(workspace.currentProject, documents)
      if (!operation) return
      try {
        const outcome = await projectLint.applyFix(diagnostic, title)
        if (!operation.isCurrent()) return
        if (outcome === 'failed')
          toast.add({
            title: 'Check failed',
            description: projectLint.error[0]() ?? undefined,
            color: 'error'
          })
        else if (outcome === 'resolved')
          toast.add({ title: 'This problem is already resolved', color: 'neutral' })
      } catch (cause) {
        if (!operation.isCurrent()) return
        toast.add({
          title: 'Could not apply the fix',
          description: cause instanceof Error ? cause.message : String(cause),
          color: 'error'
        })
      }
    },
    openDiagnostic,
    restartLanguageServer,
    copyLanguageServerReport,
    runBuild: () => {
      openConsole()
      void buildMethod.build()
    }
  })

  return {
    editorRef,
    files: { intake: fileIntake, conflicts: openedFileServices.conflicts },
    shell: {
      get windowChromeStyle() {
        return windowChromeStyle()
      },
      dashboardGroupStyle: dashboardGroupStyle,
      panels: panels,
      get mobileViewport() {
        return mobileViewport[0]()
      },
      set mobileViewport(value) {
        runWithOwner(null, () => mobileViewport[1](() => value))
      },
      get hasProject() {
        return hasProject()
      },
      get hasEditor() {
        return hasEditor()
      },
      get dirtyCount() {
        return dirtyCount()
      },
      /** The initial restore renders in place: the project opens, then its saved tabs. */
      get restorePhase(): 'idle' | 'opening' | 'tabs' {
        if (!initialRestore.pending()) return 'idle'
        return workspace.project() ? 'tabs' : 'opening'
      },
      initialProjectId,
      extensions: extensions,
      ideActions: ideActions,
      actionContext: actionContext,
      get pendingChord() {
        return chords.pending()
      },
      onAppMenuOpen: onAppMenuOpen,
      withDirtyGuard: withDirtyGuard,
      showLibrary: showLibrary,
      minecraftSync,
      buildProfiles: projectCommands.buildProfiles,
      selectProfile,
      indentSpaces: projectCommands.indentSpaces,
      editProjectConfig,
      previewProjectConfig,
      packIds: () => Object.keys(packRoots[0]()),
      get aboutOpen() {
        return aboutOpen[0]()
      },
      get guidedTour() {
        return guidedTour[0]()
      },
      set guidedTour(value) {
        runWithOwner(null, () => guidedTour[1](() => value))
      },
      set aboutOpen(value) {
        runWithOwner(null, () => aboutOpen[1](value))
      },
      openLicenses,
      get settingsOpen() {
        return settingsOpen[0]()
      },
      set settingsOpen(value) {
        runWithOwner(null, () => settingsOpen[1](() => value))
      },
      get settingsSection() {
        return settingsSection[0]()
      },
      set settingsSection(value) {
        runWithOwner(null, () => settingsSection[1](() => value))
      },
      agent: agentController
    },
    library: {
      workspace: workspace,
      recovery: recovery,
      get icons() {
        return projectIcons()
      },
      get visible() {
        return libraryVisible()
      },
      get createRequest() {
        return openCreateProjectRequest[0]()
      },
      set createRequest(value) {
        runWithOwner(null, () => openCreateProjectRequest[1](() => value))
      },
      consumeCreateRequest: consumeCreateProjectRequest,
      create: handleCreateProject,
      openRecent: openRecentProject,
      remove: removeCatalogGuarded
    },
    sidebar: {
      savedGroups: savedTabGroups,
      get desktopPane() {
        return desktopSidebarPaneId()
      },
      get secondaryPane() {
        return desktopSecondaryPaneId()
      },
      toggleRegion: toggleSidebarRegion,
      get mobilePane() {
        return mobileSidebarPaneId()
      },
      host: sidebarHost,
      get collapsed() {
        return sidebarCollapsed[0]()
      },
      set collapsed(value) {
        runWithOwner(null, () => sidebarCollapsed[1](() => value))
      },
      updateCollapsed: onSidebarCollapsedUpdate,
      get primaryItems() {
        return sidebarPrimaryItems()
      },
      get footerItems() {
        return sidebarFooterItems()
      },
      get mobileItems() {
        return mobileTabItems()
      }
    },
    editor: {
      readonlyResources: vanillaResources.host,
      projectFiles: extensionProjectFiles,
      extensionTabs: createExtensionTabs(documents, hasProject),
      featureGroups: previewServices.extensionFeatureGroups,
      references: previewServices.extensionReferences,
      prefs: { ...editorPrefs, indentSpaces: projectCommands.indentSpaces },
      idePrefs: idePrefs,
      documents: documents,
      get colorMode() {
        return editorColorMode()
      },
      get theme() {
        return editorTheme()
      },
      get toFileUri() {
        return toFileUriFn()
      },
      get contexts() {
        return editorContexts()
      },
      get resourceServices() {
        return projectResourceServices()
      },
      language: languageService,
      onOverlay: onOverlay,
      onImageOverlay: onImageOverlay,
      saveText: saveTextThroughWorkspace,
      saveBytes: saveBytesThroughWorkspace,
      readExternalText: readExternalTextThroughWorkspace,
      readExternalBytes: readExternalBytesThroughWorkspace,
      listFiles: projectFileList,
      webRoot: webProjectRoot,
      requestClose: onRequestClose,
      requestCloseMany: onRequestCloseMany,
      openPath: openExplorerFileFromEditor,
      selectTab: fileOpeners.selectTab,
      preservesFocus: fileOpeners.preservesFocus,
      openSource,
      openWith: openContributedEditor,
      revealPath: revealExplorerPath
    },
    status: {
      get path() {
        return activeFileLabel()
      },
      get language() {
        return activeLanguage()
      },
      get cursor() {
        return editorCursor[0]()
      },
      set cursor(value) {
        runWithOwner(null, () => editorCursor[1](() => value))
      },
      get hints() {
        return footerHints[0]()
      },
      set hints(value) {
        runWithOwner(null, () => footerHints[1](() => value))
      },
      setHints: onFooterHintsChange,
      get git() {
        return gitStatus()
      },
      get problems() {
        return projectDiagnostics.counts()
      },
      restartLanguage: restartLanguageServer,
      showLanguageLog: showLanguageServerLog,
      copyLanguageReport: copyLanguageServerReport,
      showProblems: showProblems
    },
    output: {
      host: panelHost,
      debugger: scriptDebugger,
      get tabs() {
        return panelTabs()
      },
      get maximized() {
        return panelMaximized[0]()
      },
      set maximized(value) {
        runWithOwner(null, () => panelMaximized[1](() => value))
      },
      panel: bottomPanel,
      build: userBuild,
      selectTab: selectBottomTab,
      toggle: toggleConsole,
      open: openConsole
    },
    command: {
      get featureGroups() {
        return featureTabProject.groups[0]()
      },
      get featureGroupsReady() {
        return featureTabProject.ready()
      },
      get featureGroupsRevision() {
        return featureTabProject.revision()
      },
      get featureGroupsLoading() {
        return featureTabProject.loading[0]()
      },
      get featureGroupsError() {
        return featureTabProject.error()
      },
      refreshFeatureGroups: featureTabProject.refresh,
      openFeatureGroup: (key: string, path: string) => explorerFeatureGroups.open(path, key),
      get packRoots() {
        return projectCommands.packRoots[0]()
      },
      set packRoots(value) {
        runWithOwner(null, () => projectCommands.packRoots[1](() => value))
      },
      get projectNamespace() {
        return projectCommands.projectNamespace[0]()
      },
      set projectNamespace(value) {
        runWithOwner(null, () => projectCommands.projectNamespace[1](() => value))
      },
      resolveProjectFileIcon: projectCommands.resolveProjectFileIcon,
      refreshProjectContext: projectCommands.refreshProjectContext,
      get commandFiles() {
        return projectCommands.commandFiles[0]()
      },
      set commandFiles(value) {
        runWithOwner(null, () => projectCommands.commandFiles[1](() => value))
      },
      get commandFilesLoading() {
        return projectCommands.commandFilesLoading[0]()
      },
      set commandFilesLoading(value) {
        runWithOwner(null, () => projectCommands.commandFilesLoading[1](() => value))
      },
      get commandFilesError() {
        return projectCommands.commandFilesError[0]()
      },
      set commandFilesError(value) {
        runWithOwner(null, () => projectCommands.commandFilesError[1](() => value))
      },
      collectCommandFiles: projectCommands.collectCommandFiles,
      get commandSymbols() {
        return projectCommands.commandSymbols[0]()
      },
      set commandSymbols(value) {
        runWithOwner(null, () => projectCommands.commandSymbols[1](() => value))
      },
      get commandSymbolsLoading() {
        return projectCommands.commandSymbolsLoading[0]()
      },
      set commandSymbolsLoading(value) {
        runWithOwner(null, () => projectCommands.commandSymbolsLoading[1](() => value))
      },
      get workspaceSymbols() {
        return projectCommands.workspaceSymbols[0]()
      },
      set workspaceSymbols(value) {
        runWithOwner(null, () => projectCommands.workspaceSymbols[1](() => value))
      },
      get workspaceSymbolsLoading() {
        return projectCommands.workspaceSymbolsLoading[0]()
      },
      set workspaceSymbolsLoading(value) {
        runWithOwner(null, () => projectCommands.workspaceSymbolsLoading[1](() => value))
      },
      searchWorkspaceSymbols: projectCommands.searchWorkspaceSymbols,
      collectCommandSymbols: projectCommands.collectCommandSymbols,
      openCommandSymbol: projectCommands.openCommandSymbol,
      get searchLoading() {
        return projectCommands.searchLoading()
      },
      get searchError() {
        return projectCommands.searchError()
      },
      get searchMatches() {
        return projectCommands.searchMatches()
      },
      findProjectMatches: projectCommands.findProjectMatches,
      onProjectSearch: projectCommands.onProjectSearch,
      onProjectReplace: projectCommands.onProjectReplace,
      get exportBusy() {
        return projectCommands.exportBusy[0]()
      },
      set exportBusy(value) {
        runWithOwner(null, () => projectCommands.exportBusy[1](() => value))
      },
      exportPackAction: projectCommands.exportPackAction,
      exportTemplateAction: projectCommands.exportTemplateAction,
      exportWorldAction: projectCommands.exportWorldAction,
      importPackAction: projectCommands.importPackAction,
      get open() {
        return commandBarOpen[0]()
      },
      set open(value) {
        runWithOwner(null, () => commandBarOpen[1](() => value))
      },
      get mode() {
        return commandBarMode[0]()
      },
      set mode(value) {
        runWithOwner(null, () => commandBarMode[1](() => value))
      },
      openFile: openExplorerFile
    },
    featureStudio: featureStudio.pane,
    texture: {
      get creating() {
        return textureCreation.creating()
      },
      get error() {
        return textureCreation.error()
      },
      createTexture: textureCreation.createTexture,
      createTextureSetForExistingTexture: textureCreation.createTextureSetForExistingTexture,
      createAnimationForExistingTexture: textureCreation.createAnimationForExistingTexture,
      get open() {
        return createTextureOpen[0]()
      },
      set open(value) {
        runWithOwner(null, () => createTextureOpen[1](() => value))
      },
      get target() {
        return createTextureTarget[0]()
      },
      set target(value) {
        runWithOwner(null, () => createTextureTarget[1](() => value))
      },
      get setupOpen() {
        return textureSetupOpen[0]()
      },
      set setupOpen(value) {
        runWithOwner(null, () => textureSetupOpen[1](() => value))
      },
      get setupKind() {
        return textureSetupKind[0]()
      },
      set setupKind(value) {
        runWithOwner(null, () => textureSetupKind[1](() => value))
      },
      get setupPath() {
        return textureSetupPath[0]()
      },
      set setupPath(value) {
        runWithOwner(null, () => textureSetupPath[1](() => value))
      },
      get setupWidth() {
        return textureSetupWidth[0]()
      },
      set setupWidth(value) {
        runWithOwner(null, () => textureSetupWidth[1](() => value))
      },
      get setupHeight() {
        return textureSetupHeight[0]()
      },
      set setupHeight(value) {
        runWithOwner(null, () => textureSetupHeight[1](() => value))
      },
      createSet: onCreateTextureSetForExisting,
      createAnimation: onCreateAnimationForExisting,
      create: onCreateTexture
    },
    structure: {
      get open() {
        return voxelCreation.structure.open()
      },
      set open(value) {
        voxelCreation.structure.setOpen(value)
      },
      setOpen: voxelCreation.structure.setOpen,
      get directory() {
        return voxelCreation.structure.directory()
      },
      get name() {
        return voxelCreation.structure.name()
      },
      get creating() {
        return voxelCreation.structure.creating()
      },
      get error() {
        return voxelCreation.structure.error()
      },
      run: voxelCreation.structure.run,
      show: voxelCreation.structure.show,
      create: voxelCreation.createStructure
    },
    jigsaw: {
      get open() {
        return voxelCreation.jigsaw.open()
      },
      set open(value) {
        voxelCreation.jigsaw.setOpen(value)
      },
      setOpen: voxelCreation.jigsaw.setOpen,
      get directory() {
        return voxelCreation.jigsaw.directory()
      },
      get creating() {
        return voxelCreation.jigsaw.creating()
      },
      get error() {
        return voxelCreation.jigsaw.error()
      },
      run: voxelCreation.jigsaw.run,
      show: voxelCreation.jigsaw.show,
      create: voxelCreation.createJigsaw
    },
    world: {
      get open() {
        return voxelCreation.world.open()
      },
      set open(value) {
        voxelCreation.world.setOpen(value)
      },
      setOpen: voxelCreation.world.setOpen,
      get directory() {
        return voxelCreation.world.directory()
      },
      get target() {
        return voxelCreation.world.target()
      },
      get creating() {
        return voxelCreation.world.creating()
      },
      get error() {
        return voxelCreation.world.error()
      },
      run: voxelCreation.world.run,
      show: voxelCreation.world.show,
      create: (input: WorldCreateInput) =>
        voxelCreation.world.target() === 'server'
          ? createServerWorld(input)
          : voxelCreation.createWorld(input)
    },
    deviceLink,
    liveReload,
    buildMethod,
    exportDialog: {
      get open() {
        return projectCommands.exportDialogOpen[0]()
      },
      set open(value) {
        runWithOwner(null, () => projectCommands.exportDialogOpen[1](() => value))
      },
      get busy() {
        return projectCommands.exportBusy[0]()
      },
      get error() {
        return projectCommands.exportError()
      },
      get packs() {
        return Object.keys(packRoots[0]())
      },
      get worlds() {
        return templateWorlds[0]()
      },
      get worldDiscovery() {
        return worldDiscovery[0]()
      },
      get channels() {
        const profiles = projectCommands.buildProfiles()
        const development = developmentProfile(workspace.buildMode(), workspace.buildProfile())
        return {
          release: exportChannels(findProfile(profiles, 'release')),
          development: exportChannels(findProfile(profiles, development))
        }
      },
      run: projectCommands.exportFromDialog
    },
    dialogs: {
      get dirtyRequest() {
        return dirtyGuardRequest[0]()
      },
      set dirtyRequest(value) {
        runWithOwner(null, () => dirtyGuardRequest[1](() => value))
      },
      resolveDirty: resolveDirtyGuard,
      currentDirtyRequest: dirtyGuard.currentRequest,
      get setupRequest() {
        return folderSetup.request()
      },
      currentSetupRequest: folderSetup.current,
      currentCloseRequest: persistence.currentCloseRequest,
      get open() {
        return closeConfirmOpen[0]()
      },
      set open(value) {
        runWithOwner(null, () => closeConfirmOpen[1](() => value))
      },
      get payload() {
        return closeConfirmPayload[0]()
      },
      set payload(value) {
        runWithOwner(null, () => closeConfirmPayload[1](() => value))
      },
      get busy() {
        return closeConfirmBusy[0]()
      },
      set busy(value) {
        runWithOwner(null, () => closeConfirmBusy[1](() => value))
      },
      get count() {
        return closeConfirmCount()
      },
      get files() {
        return closeConfirmFiles[0]()
      },
      set files(value) {
        runWithOwner(null, () => closeConfirmFiles[1](() => value))
      },
      cancel: cancelCloseConfirm,
      updateOpen: onCloseConfirmOpenChange,
      save: saveAndCloseConfirm,
      discard: discardAndCloseConfirm
    },
    runtime: {
      parseMcstructure,
      // The language session assembles from its index; nothing is shipped.
      assembleJigsawPreview: async (input: JigsawPreviewInput) => {
        const connection = await languageService.waitForIndex()
        if (!connection.assembleJigsaw)
          throw new Error('This language host cannot assemble jigsaw previews.')
        // Unsaved Structure Studio edits go along; saved bytes are indexed.
        const overlays = documents.controller.sources.capture(path => STRUCTURE_PATH.test(path))
        return connection.assembleJigsaw({ ...input, overlays })
      },
      openMcstructureSession
    }
  }
}
