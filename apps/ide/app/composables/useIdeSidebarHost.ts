import { Accessor, createMemo, createSignal } from '@solidjs/signals'
import { whenSettled } from '~/runtime/settled'
import { captureProjectOperation } from '~/utils/projectOperation'

import type {
  FileIconAppearance,
  GitDiff,
  GitFileStatus,
  GitStatus,
  OpenedProject,
  ProjectSearchMatch,
  ProjectSearchQuery
} from '@salplabs/ide-runtime/protocol'
import type { SidebarHost, SidebarOpenEditor, SidebarOpenOptions } from '~/shared/sidebarHost'
import type { TextureCreateDraft } from '~/shared/assets/textureCreateTarget'
import { sameItems } from '~/utils/shallowEqual'
import type { ProblemPathSummary } from '~/utils/problems'
import type { SidebarPaneId } from '~/utils/sidebarPanes'
import type { IdeDocuments } from './useIdeDocuments'
import type { ExtensionHost } from './useIdeExtensions'
import type { TemplateExportTarget } from '~/utils/templateExport'
import { DiscardedEdits } from '~/workbench/resources/discardedEdits'

type OpenFile = (
  path: string,
  options?: {
    preview?: boolean
    preserveFocus?: boolean
    beside?: { groupId: string; side: 'before' | 'after' }
  }
) => unknown

const EMPTY_UNUSED: ReadonlyMap<string, string> = new Map()

/**
 * Build the single reactive {@link SidebarHost} every sidebar pane injects.
 * The shell passes its existing state and commands in; panes never reach
 * into the page controller directly.
 */
export function useIdeSidebarHost(deps: {
  project: Accessor<OpenedProject | null>
  currentProject?: () => OpenedProject | null
  subscribeProjectChange?: (listener: () => void) => () => void
  runtimeKind: Accessor<'web' | 'tauri'>
  documents: IdeDocuments
  activePath: Accessor<string | null>
  packRoots: Accessor<Record<string, string>>
  worldRoots: Accessor<string[]>
  refreshRevision: Accessor<number>
  problems: Accessor<ProblemPathSummary>
  /** Files nothing is known to use, with why. */
  unusedFiles?: Accessor<ReadonlyMap<string, string>>
  gitStatus: Accessor<GitStatus | null>
  gitStatusByPath: Accessor<Record<string, GitFileStatus>>
  extensionHost: ExtensionHost
  searchLoading: Accessor<boolean>
  searchError: Accessor<string | null>
  searchMatches: Accessor<ProjectSearchMatch[]>
  clearSearch(): void
  listProjectFiles: () => Promise<string[]> | string[]
  resolveFileIcon: (path: string) => FileIconAppearance
  openFile: OpenFile
  setClipboardTarget?: SidebarHost['setClipboardTarget']
  openWith: (openerId: string, path: string) => unknown
  revealPathInEditor: (path: string, line?: number, column?: number) => unknown
  showPane: (id: SidebarPaneId) => void
  showEditor: () => void
  requestClose: (payloads: Array<{ id: string; path: string; dirty: boolean }>) => void
  featureGroups?: SidebarHost['featureGroups']
  duplicateFeature?: SidebarHost['duplicateFeature']
  vanillaImport?: SidebarHost['vanillaImport']
  importFiles?: SidebarHost['importFiles']
  pickImportFiles?: SidebarHost['pickImportFiles']
  applyMutation: SidebarHost['applyMutation']
  revealInFileManager: (path: string) => Promise<void>
  revealNativePath: (path: string) => Promise<void>
  createTexture: (draft: TextureCreateDraft) => void
  createStructure: (directory: string, name?: string) => void
  createJigsaw: (directory: string) => void
  createWorld: (directory: string) => void
  /** Open world creation for the dedicated server. */
  createServerWorld: () => void
  openServerPanel: () => void
  previewWorld: (path: string) => void
  exportWorldTemplate: (target: TemplateExportTarget) => void | Promise<void>
  exportWorld: (target: TemplateExportTarget) => void | Promise<void>
  refreshGitStatus: () => Promise<GitStatus | null>
  setGitStatus: (status: GitStatus | null) => void
  openDiff: (diff: GitDiff, originalPath?: string | null) => void
  worktreeChanged: () => void | Promise<void>
  withDirtyGuard: SidebarHost['withDirtyGuard']
  withFileGuard: SidebarHost['withFileGuard']
  find: (query: ProjectSearchQuery) => Promise<void>
  replace: (
    query: ProjectSearchQuery,
    replacement: string,
    paths: readonly string[]
  ) => Promise<void>
}) {
  const currentProject = deps.currentProject ?? deps.project
  const [revealRequest, setRevealRequest] = createSignal<{ path: string; serial: number } | null>(
    null
  )
  const [focusRequest, setFocusRequest] = createSignal<{
    pane: SidebarPaneId
    serial: number
    section?: string
  } | null>(null)
  const [createRequest, setCreateRequest] = createSignal<{
    kind: 'file' | 'directory'
    serial: number
  } | null>(null)
  const [searchSeed, setSearchSeed] = createSignal<string | null>(null)
  const [includeSeed, setIncludeSeed] = createSignal<string | null>(null)
  let serial = 0

  const openEditors = createMemo<SidebarOpenEditor[]>(
    () => {
      const documents = deps.documents
      const focusedGroup = documents.focusedGroupId()
      const tabs = new Map(documents.tabs().map(tab => [tab.id, tab]))
      const out: SidebarOpenEditor[] = []
      documents.groups().forEach((group, groupIndex) => {
        for (const tabId of group.tabIds) {
          const tab = tabs.get(tabId)
          if (!tab || tab.kind === 'agent' || !tab.path) continue
          out.push({
            groupId: group.id,
            groupIndex,
            tabId,
            title: tab.title,
            path: tab.path,
            kind: tab.kind,
            preview: tab.preview,
            dirty: documents.tabHost.readDirty(tabId),
            active: group.id === focusedGroup && group.activeTabId === tabId
          })
        }
      })
      return out
    },
    { equals: sameItems }
  )

  function requestFocus(pane: SidebarPaneId, section?: string) {
    setFocusRequest(() => ({ pane, serial: ++serial, section }))
  }

  function beside(options?: SidebarOpenOptions) {
    if (!options?.side) return undefined
    const groupId = deps.documents.focusedGroupId()
    return groupId ? { groupId, side: 'after' as const } : undefined
  }

  /** Show the Search pane, optionally seeding the query and include pattern. */
  function focusSearch(options: { seed?: string | null; include?: string | null } = {}) {
    setSearchSeed(() => options.seed ?? null)
    setIncludeSeed(() => options.include ?? null)
    deps.showPane('search')
    void whenSettled(() => requestFocus('search'))
  }

  /** Show the Explorer and start its inline create row. */
  function requestCreate(kind: 'file' | 'directory') {
    deps.showPane('explorer')
    void whenSettled(() => setCreateRequest(() => ({ kind, serial: ++serial })))
  }

  // A plain object with getters over refs: reads are tracked by whichever
  // effect renders them, and nothing (fs handles, git, the extension host's
  // refs) gets deep-proxied or unwrapped.
  const host: SidebarHost = {
    featureGroups: deps.featureGroups,
    duplicateFeature: deps.duplicateFeature,
    vanillaImport: deps.vanillaImport,
    readProject: deps.project,
    // `currentProject` answers at once inside a command but notifies nobody, so
    // both also read the project signal: whoever renders them follows a switch.
    get fs() {
      deps.project()
      return currentProject()?.fs ?? null
    },
    get projectName() {
      return deps.project()?.name
    },
    subscribeProjectChange: deps.subscribeProjectChange,
    get projectKey() {
      deps.project()
      return currentProject()?.id
    },
    get projectPath() {
      const project = deps.project()
      return project?.origin === 'native' ? project.locationKey : null
    },
    get runtimeKind() {
      return deps.runtimeKind()
    },
    get packRoots() {
      return deps.packRoots()
    },
    get worldRoots() {
      return deps.worldRoots()
    },
    get refreshRevision() {
      return deps.refreshRevision()
    },
    async listProjectFiles() {
      const operation = captureProjectOperation(currentProject, deps.documents)
      return operation ? operation.run(() => deps.listProjectFiles()) : []
    },
    async readText(path: string) {
      const operation = captureProjectOperation(currentProject, deps.documents)
      if (!operation) return null
      try {
        return await operation.readText(path)
      } catch {
        return null
      }
    },
    editorSelection() {
      if (typeof document === 'undefined') return null
      const text = document.getSelection()?.toString().trim() ?? ''
      return text ? text.slice(0, 8_000) : null
    },
    resolveFileIcon: (path: string) => deps.resolveFileIcon(path),

    get activePath() {
      return deps.activePath()
    },
    get unsavedPaths() {
      return deps.documents.resources.unsavedPaths
    },
    get openEditors() {
      return openEditors()
    },
    get revealRequest() {
      return revealRequest()
    },
    get focusRequest() {
      return focusRequest()
    },
    get createRequest() {
      return createRequest()
    },
    openFile: (path: string, options?: SidebarOpenOptions) =>
      void deps.openFile(path, {
        preview: options?.preview ?? true,
        beside: beside(options),
        preserveFocus: options?.preserveFocus
      }),
    openWith: (openerId: string, path: string) => void deps.openWith(openerId, path),
    setClipboardTarget: deps.setClipboardTarget,
    activateEditor(groupId: string, tabId: string) {
      deps.showEditor()
      deps.documents.setActiveTab(groupId, tabId)
      deps.documents.focusGroup(groupId)
    },
    closeEditors(editors: readonly SidebarOpenEditor[]) {
      if (editors.length === 0) return
      deps.requestClose(
        editors.map(editor => ({ id: editor.tabId, path: editor.path, dirty: editor.dirty }))
      )
    },
    revealInExplorer(path: string) {
      deps.showPane('explorer')
      setRevealRequest(() => ({ path, serial: ++serial }))
    },
    showPane(id: SidebarPaneId) {
      deps.showPane(id)
      void whenSettled(() => requestFocus(id))
    },

    get problems() {
      return deps.problems()
    },
    get unusedFiles() {
      return deps.unusedFiles?.() ?? EMPTY_UNUSED
    },

    importFiles: deps.importFiles,
    pickImportFiles: deps.pickImportFiles,
    captureProjectOperation: () => captureProjectOperation(currentProject, deps.documents),
    applyMutation: deps.applyMutation,
    get revealInFileManager() {
      const project = deps.project()
      return deps.runtimeKind() === 'tauri' && project?.origin === 'native'
        ? deps.revealInFileManager
        : null
    },
    get revealNativePath() {
      return deps.runtimeKind() === 'tauri' ? deps.revealNativePath : null
    },
    createTexture: deps.createTexture,
    createStructure: deps.createStructure,
    createJigsaw: deps.createJigsaw,
    createWorld: deps.createWorld,
    createServerWorld: deps.createServerWorld,
    openServerPanel: deps.openServerPanel,
    previewWorld: deps.previewWorld,
    exportWorldTemplate: deps.exportWorldTemplate,
    exportWorld: deps.exportWorld,

    get git() {
      return deps.project()?.git ?? null
    },
    get gitStatus() {
      return deps.gitStatus()
    },
    get gitStatusByPath() {
      return deps.gitStatusByPath()
    },
    refreshGitStatus: deps.refreshGitStatus,
    setGitStatus: deps.setGitStatus,
    openDiff: deps.openDiff,
    worktreeChanged: deps.worktreeChanged,
    withDirtyGuard: deps.withDirtyGuard,
    withFileGuard: deps.withFileGuard,
    unsavedEdits: paths =>
      new DiscardedEdits(paths.flatMap(path => deps.documents.unsavedWithin(path))),

    search: {
      get loading() {
        return deps.searchLoading()
      },
      get error() {
        return deps.searchError()
      },
      get matches() {
        return deps.searchMatches()
      },
      get seed() {
        return searchSeed()
      },
      get includeSeed() {
        return includeSeed()
      }
    },
    find: deps.find,
    replace: deps.replace,
    clearSearch: deps.clearSearch,
    async openMatch(match: ProjectSearchMatch, options?: SidebarOpenOptions) {
      const operation = captureProjectOperation(currentProject, deps.documents)
      if (!operation) return
      try {
        await operation.run(() =>
          deps.openFile(match.path, { preview: options?.preview ?? true, beside: beside(options) })
        )
        await operation.run(() => deps.revealPathInEditor(match.path, match.line, match.column))
      } catch (error) {
        if (operation.isCurrent()) throw error
      }
    },
    findInFolder(path: string) {
      focusSearch({ include: path ? `${path}/**` : null })
    },

    get extensionHost() {
      return deps.extensionHost
    }
  }

  return { host, focusSearch, requestFocus, requestCreate }
}
