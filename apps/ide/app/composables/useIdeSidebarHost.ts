import { Accessor, createMemo } from '@solidjs/signals'
import type { ProjectLifetime } from '~/utils/projectOperation'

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
import type { IdeDocuments } from './useIdeDocuments'
import type { SidebarRequests } from './useSidebarRequests'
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
  projectNow(): OpenedProject | null
  subscribeProjectChange: SidebarHost['subscribeProjectChange']
  lifetime: ProjectLifetime
  runtimeKind: Accessor<'web' | 'tauri'>
  documents: IdeDocuments
  requests: SidebarRequests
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
  showEditor: () => void
  requestClose: (tabIds: readonly string[]) => void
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
  const { lifetime, projectNow, requests } = deps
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
            dirty: documents.tabHost.isDirty(tabId),
            active: group.id === focusedGroup && group.activeTabId === tabId
          })
        }
      })
      return out
    },
    { equals: sameItems }
  )

  function beside(options?: SidebarOpenOptions) {
    if (!options?.side) return undefined
    const groupId = deps.documents.focusedGroupId()
    return groupId ? { groupId, side: 'after' as const } : undefined
  }

  // A plain object with getters over refs: reads are tracked by whichever
  // effect renders them, and nothing (fs handles, git, the extension host's
  // refs) gets deep-proxied or unwrapped.
  const host: SidebarHost = {
    featureGroups: deps.featureGroups,
    duplicateFeature: deps.duplicateFeature,
    vanillaImport: deps.vanillaImport,
    readProject: deps.project,
    // `projectNow` answers at once inside a command but notifies nobody, so
    // both also read the project signal: whoever renders them follows a switch.
    get fs() {
      deps.project()
      return projectNow()?.fs ?? null
    },
    get projectName() {
      return deps.project()?.name
    },
    subscribeProjectChange: deps.subscribeProjectChange,
    get projectKey() {
      deps.project()
      return projectNow()?.id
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
      const operation = lifetime.capture()
      return operation ? operation.run(() => deps.listProjectFiles()) : []
    },
    async readText(path: string) {
      const operation = lifetime.capture()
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
      return requests.revealRequest()
    },
    get focusRequest() {
      return requests.focusRequest()
    },
    get createRequest() {
      return requests.createRequest()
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
      deps.requestClose(editors.map(editor => editor.tabId))
    },
    revealInExplorer: requests.revealInExplorer,
    showPane: id => requests.showPane(id),

    get problems() {
      return deps.problems()
    },
    get unusedFiles() {
      return deps.unusedFiles?.() ?? EMPTY_UNUSED
    },

    importFiles: deps.importFiles,
    pickImportFiles: deps.pickImportFiles,
    captureProjectOperation: () => lifetime.capture(),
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
    unsavedEditsNow: paths =>
      new DiscardedEdits(paths.flatMap(path => deps.documents.unsavedWithinNow(path))),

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
        return requests.searchSeed()
      },
      get includeSeed() {
        return requests.includeSeed()
      }
    },
    find: deps.find,
    replace: deps.replace,
    clearSearch: deps.clearSearch,
    async openMatch(match: ProjectSearchMatch, options?: SidebarOpenOptions) {
      const operation = lifetime.capture()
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
      requests.focusSearch({ include: path ? `${path}/**` : null })
    },

    get extensionHost() {
      return deps.extensionHost
    }
  }

  return host
}
