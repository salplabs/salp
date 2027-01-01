import { useExtensionProjectFiles } from '~/files/useExtensionProjectFiles'
import { useIdeFileIntake } from '~/files/useIdeFileIntake'
import type { ProjectConfig } from '~/project/useProjectConfig'
import type { ProjectFiles } from '~/files/useProjectFiles'
import {
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  runWithOwner,
  untrack
} from '@solidjs/signals'
import type { SourcePosition } from '~/workbench/editor/editorRegistry'
import type { ContributedFileOpenOptions } from '@salplabs/ide-core'
import type { GitDiff } from '@salplabs/ide-runtime/browser/shell'
import { resolveWebProjectDirectoryHandle } from '@salplabs/ide-runtime/browser/hub'
import { useIdeFileOpeners, type IdeFileOpenersOptions } from '~/files/useIdeFileOpeners'
import type { useIdePanels } from '~/shell/useIdePanels'
import type { NotificationSink } from '~/utils/notifications'
import { formatBundledNotices, loadBundledNotices } from '~/utils/bundledNotices'
import { retainReadonlyResourcePath } from '~/workbench/resources/resourceAccess'
import type { FooterHint } from '~/workbench/panels/footerHints'
import { preferenceSnapshot } from '~/utils/idePreferences'
import type { createSavedGroups } from './documents'
import type { Project } from './project'

type ExtensionFileOptions = Parameters<typeof useExtensionProjectFiles>[0]

/** Options for the Explorer's "Open With…" that differ from the opener's defaults. */
const SIDEBAR_OPEN_OPTIONS: Partial<Record<string, { preview?: boolean; split?: boolean }>> = {
  'structure-preview': { preview: true },
  'structure-edit': { preview: false },
  image: { split: true }
}

export function trackFiles({ workspace, documents, openedFiles }: Project) {
  const [explorerRevision, setExplorerRevision] = createSignal(0)
  const [cursor, setCursor] = createSignal<{ line: number; column: number } | null>(null)
  const [hints, setHints] = createSignal<FooterHint[]>([])
  const [rememberedFilePath, remember] = createSignal<string | null>(null)
  const forgetFile = () => remember(null)
  onCleanup(documents.subscribeActivation(forgetFile))
  createEffect(documents.activeTab, tab => {
    untrack(() => {
      if (tab && tab.kind !== 'agent' && tab.path) remember(tab.path)
    })
  })
  const activeFilePath = createMemo(() => {
    const tab = documents.activeTab()
    if (tab && tab.kind !== 'agent' && tab.path) return tab.path
    return rememberedFilePath()
  })
  const shownLooseFiles = createMemo(() => openedFiles.shownBy(documents.tabs()))
  createEffect(shownLooseFiles, shown => openedFiles.retainShown(shown))
  const hasEditor = createMemo(() => workspace.hasProject() || shownLooseFiles().size > 0)
  return {
    activeFilePath,
    hasEditor,
    shownLooseFiles,
    dirtyCount: documents.dirtyCount,
    explorerRevision,
    refreshExplorer: () => setExplorerRevision(previous => previous + 1),
    forgetFile,
    get cursor() {
      return cursor()
    },
    set cursor(value) {
      runWithOwner(null, () => setCursor(value))
    },
    hints,
    setHints,
    reset() {
      setCursor(null)
      setHints([])
    }
  }
}

export function watchGit(
  workspace: Project['workspace'],
  panels: ReturnType<typeof useIdePanels>,
  startupSettled: () => boolean,
  refreshGitStatusQuietly: () => Promise<void>
) {
  createEffect(
    () =>
      [startupSettled() || panels.isPaneVisible('sourceControl'), workspace.project()?.id] as const,
    ([allowed, projectId]) => {
      if (!allowed || !projectId) return
      untrack(refreshGitStatusQuietly)
    }
  )
}

/** Gives interface extensions access to the project files. */
export function createExtensionFiles({
  project: { lifetime, documents },
  icon,
  publisher,
  files,
  fileOpeners,
  remove,
  imported
}: Pick<ExtensionFileOptions, 'icon' | 'remove' | 'imported'> & {
  project: Project
  publisher: ProjectFiles['publisher']
  files: ReturnType<typeof createFileCommands>
  fileOpeners: ReturnType<typeof useIdeFileOpeners>
}) {
  return useExtensionProjectFiles({
    icon,
    lifetime,
    documents,
    ...publisher,
    remove,
    open: async (path, { with: opener, at }) => {
      if (opener) await files.openSidebarFileWith(opener, path)
      else if (at) await fileOpeners.openFileLocation(path, at.line + 1, at.character + 1)
      else await fileOpeners.openExplorerFile(path, { preview: false })
    },
    imported
  })
}

export function createFileOpeners({
  project: { workspace, documents, openedFiles },
  config,
  savedTabGroups,
  ...options
}: Pick<IdeFileOpenersOptions, 'panels' | 'languageService' | 'requestFeatureGroup' | 'editor'> & {
  project: Project
  config: ProjectConfig
  savedTabGroups: ReturnType<typeof createSavedGroups>
}) {
  /** What the studios read, if there is a file to open. */
  const contextsNow = () =>
    workspace.hasProject() || openedFiles.count() ? documents.resources.services.contexts : null
  return useIdeFileOpeners({
    ...options,
    workspace,
    documents,
    openedFiles,
    modelPreviewContext: () => contextsNow()?.model ?? null,
    textureContext: () => contextsNow()?.texture ?? null,
    structureRoot: () => config.packRoots().behaviorPack ?? 'BP',
    savedGroups: {
      enabled: () => preferenceSnapshot().openSavedGroupForFile,
      openForFile: savedTabGroups.openForFile
    }
  })
}

export function createFileCommands(options: {
  project: Project
  fileOpeners: ReturnType<typeof useIdeFileOpeners>
  panels: ReturnType<typeof useIdePanels>
  scheduleWatchBuild(): void
  toast: NotificationSink
}) {
  const {
    project: { workspace, documents, openedFiles, lifetime },
    fileOpeners,
    panels,
    toast
  } = options
  const { openExplorerFileAsText } = fileOpeners
  async function revealNativePath(path: string): Promise<void> {
    const native = await import('@salplabs/ide-runtime/desktop')
    await native.revealNativePath(path)
  }
  async function revealInFileManager(path: string) {
    const operation = lifetime.capture()
    if (workspace.runtimeKind() !== 'tauri' || !operation || operation.project.origin !== 'native')
      return
    const native = await operation.run(() => import('@salplabs/ide-runtime/desktop'))
    await operation.run(() => native.revealNativeProjectPath(operation.project.locationKey, path))
  }
  let licensesPath: string | undefined
  /** Cached for the whole session, because a project switch closes the file. */
  let licensesBytes: Promise<Uint8Array> | undefined
  /**
   * Opens the notices as a read-only file outside the project, so that it also works without one.
   */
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
  function openGitDiff(diff: GitDiff, originalPath?: string | null) {
    if (!diff.path) return
    panels.showPanel('editor')
    fileOpeners.openDiff({
      path: diff.path,
      originalPath: diff.originalPath ?? originalPath,
      patch: diff.patch,
      original: diff.original,
      modified: diff.modified,
      texture: diff.texture,
      staged: diff.staged
    })
  }
  async function onGitWorktreeChanged() {
    const operation = lifetime.capture()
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
      // Browsers have no file events, so start the watch build here.
      options.scheduleWatchBuild()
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
  const webProjectRoot = (): Promise<FileSystemDirectoryHandle | null> => {
    const opened = workspace.project()
    if (!opened || opened.origin === 'native') return Promise.resolve(null)
    return resolveWebProjectDirectoryHandle(opened)
  }
  async function openProblem(path: string, line: number, column: number) {
    const operation = lifetime.capture()
    if (!operation) return
    try {
      await operation.run(() =>
        fileOpeners.openFileLocation(path, line, column, operation.isCurrent)
      )
    } catch (error) {
      if (operation.isCurrent()) throw error
    }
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
  async function openSource(
    path: string,
    { position, ...options }: { preview?: boolean; position?: SourcePosition } = {}
  ) {
    await openExplorerFileAsText(path, options)
    const tab = documents.groupStore.getActiveTab()
    if (!position || !tab) return
    const { line, character } = position
    // Pass the tab, because the file may open in another editor by default.
    await fileOpeners.openFileLocation(path, line + 1, character + 1, undefined, {
      record: false,
      tabId: tab.id
    })
  }
  /** Opens a file with the editor chosen in the Explorer's "Open With…". */
  function openSidebarFileWith(openerId: string, path: string) {
    if (openerId === 'text') return openExplorerFileAsText(path, { preview: false })
    return fileOpeners.openWith(openerId, path, SIDEBAR_OPEN_OPTIONS[openerId])
  }
  return {
    revealNativePath,
    revealInFileManager,
    openLicenses,
    openGitDiff,
    onGitWorktreeChanged,
    webProjectRoot,
    openProblem,
    openContributedEditor,
    openSource,
    openSidebarFileWith
  }
}

export function createFileIntake(options: {
  project: Project
  fileOpeners: ReturnType<typeof useIdeFileOpeners>
  config: ProjectConfig
  publisher: ProjectFiles['publisher']
  toast: NotificationSink
  initialWorkspaceReady: Promise<void>
  withDirtyGuard: Parameters<typeof useIdeFileIntake>[0]['withDirtyGuard']
  refreshGitStatusQuietly(): Promise<void>
  refreshExplorer(): void
}) {
  const {
    project: { workspace, documents, openedFiles, lifetime },
    fileOpeners,
    toast,
    initialWorkspaceReady,
    withDirtyGuard,
    refreshGitStatusQuietly,
    refreshExplorer
  } = options
  const { packRoots, refreshProjectContext } = options.config
  const { captureFileChangeNotifications, markProjectIndexDirty } = options.publisher
  return useIdeFileIntake({
    workspace,
    lifetime,
    documents,
    files: openedFiles,
    toast,
    initialWorkspaceReady,
    packRoots: () => packRoots(),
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
    captureFileChangeNotifications,
    async refresh() {
      markProjectIndexDirty()
      refreshExplorer()
      await refreshProjectContext()
      void refreshGitStatusQuietly()
    }
  })
}
