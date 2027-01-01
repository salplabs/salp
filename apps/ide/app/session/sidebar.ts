import type { useIdeFileOpeners } from '~/files/useIdeFileOpeners'
import type { useIdeFileIntake } from '~/files/useIdeFileIntake'
import type { useIdeGitStatus } from '~/workbench/sourceControl/useIdeGitStatus'
import type { PreviewServices } from '~/files/useIdePreviewServices'
import type { ProjectFiles } from '~/files/useProjectFiles'
import type { useProjectSearch } from '~/workbench/search/useProjectSearch'
import type { useProjectExport } from '~/builds/useProjectExport'
import type { ProjectConfig } from '~/project/useProjectConfig'
import type { useLanguageService } from '~/language/useLanguageService'
import { createMemo } from '@solidjs/signals'
import type {
  SidebarHost,
  SidebarOpenEditor,
  SidebarOpenOptions
} from '~/shell/sidebar/sidebarHost'
import type { SidebarRequests } from '~/shell/sidebar/useSidebarRequests'
import type { ExplorerHost } from '~/workbench/explorer/explorerHost'
import type { SourceControlHost } from '~/workbench/sourceControl/sourceControlHost'
import type { SearchHost } from '~/workbench/search/searchHost'
import type { WorldsHost } from '~/minecraft/worlds/worlds'
import type { ExtensionsHost } from '~/extensions/extensionsHost'
import { sameItems } from '~/shared/shallowEqual'
import { DiscardedEdits } from '~/workbench/resources/discardedEdits'
import type { ProjectSearchMatch } from '@salplabs/ide-runtime/protocol'
import { useUnusedFiles } from '~/files/useUnusedFiles'
import { preferenceSnapshot } from '~/settings/idePreferences'
import type { createFileCommands, trackFiles } from './files'
import type { createLayout, createPanelLayout } from './layout'
import type { createCreation } from './creation'
import type { ProjectServices } from './project'

export function createSidebar(
  options: Pick<
    ExplorerHost,
    | 'featureGroups'
    | 'duplicateFeature'
    | 'vanillaImport'
    | 'setClipboardTarget'
    | 'applyMutation'
    | 'withFileGuard'
  > & {
    worldRoots(): readonly string[]
    problems(): ExplorerHost['problems']
    extensionHost: ExtensionsHost['extensionHost']
    requests: SidebarRequests
    revealPathInEditor(path: string, line?: number, column?: number): unknown
    requestClose(tabIds: readonly string[]): void
    withDirtyGuard: SourceControlHost['withDirtyGuard']
    project: ProjectServices
    status: ReturnType<typeof trackFiles>
    layout: ReturnType<typeof createLayout>
    panelLayout: ReturnType<typeof createPanelLayout>
    languageService: ReturnType<typeof useLanguageService>
    previewServices: PreviewServices
    projectFiles: ProjectFiles
    projectSearch: ReturnType<typeof useProjectSearch>
    projectExport: ReturnType<typeof useProjectExport>
    config: ProjectConfig
    fileOpeners: ReturnType<typeof useIdeFileOpeners>
    fileIntake: ReturnType<typeof useIdeFileIntake>
    files: ReturnType<typeof createFileCommands>
    git: ReturnType<typeof useIdeGitStatus>
    creation: ReturnType<typeof createCreation>
  }
) {
  const {
    project: { workspace, documents, lifetime },
    layout: { panels },
    panelLayout: { showServerPanel },
    languageService,
    previewServices,
    projectFiles,
    projectSearch,
    projectExport,
    fileOpeners,
    fileIntake,
    git,
    creation
  } = options
  const { files, requests, status, config } = options
  const unusedFiles = useUnusedFiles({
    enabled: () => preferenceSnapshot().explorerUnusedHints,
    project: () => workspace.projectNow(),
    revision: () => [
      languageService.indexReady(),
      languageService.indexRevision(),
      languageService.builtRevision(),
      projectFiles.revision()
    ],
    request: previewServices.requestUnusedFiles
  })
  const openEditors = createMemo<SidebarOpenEditor[]>(
    () => {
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
    const groupId = documents.focusedGroupId()
    return groupId ? { groupId, side: 'after' as const } : undefined
  }

  class ProjectBinding {
    // Commands read the new project immediately. Views also follow the next publication.
    get fs() {
      workspace.project()
      return workspace.projectNow()?.fs ?? null
    }
    get projectKey() {
      workspace.project()
      return workspace.projectNow()?.id
    }
    get focusRequest() {
      return requests.focusRequest()
    }
    captureProjectOperation() {
      return lifetime.capture()
    }
  }

  const openFile = (path: string, options?: SidebarOpenOptions) =>
    void fileOpeners.openExplorerFile(path, {
      preview: options?.preview ?? true,
      beside: beside(options),
      preserveFocus: options?.preserveFocus
    })
  const readText = async (path: string) => {
    const operation = lifetime.capture()
    if (!operation) return null
    try {
      return await operation.readText(path)
    } catch {
      return null
    }
  }
  class ExplorerFiles extends ProjectBinding implements ExplorerHost {
    featureGroups = options.featureGroups
    duplicateFeature = options.duplicateFeature
    vanillaImport = options.vanillaImport
    readProject = workspace.project
    get projectName() {
      return workspace.project()?.name
    }
    get projectPath() {
      const project = workspace.project()
      return project?.origin === 'native' ? project.locationKey : null
    }
    get packRoots() {
      return config.packRoots()
    }
    get worldRoots() {
      return options.worldRoots()
    }
    get refreshRevision() {
      return status.explorerRevision()
    }
    async listProjectFiles() {
      const operation = lifetime.capture()
      return operation ? operation.run(() => projectFiles.listShown()) : []
    }
    resolveFileIcon = config.resolveProjectFileIcon
    get activePath() {
      return status.activeFilePath()
    }
    get unsavedPaths() {
      return documents.resources.unsavedPaths
    }
    get openEditors() {
      return openEditors()
    }
    get revealRequest() {
      return requests.revealRequest()
    }
    get createRequest() {
      return requests.createRequest()
    }
    openFile = openFile
    openWith = (openerId: string, path: string) => void files.openSidebarFileWith(openerId, path)
    setClipboardTarget = options.setClipboardTarget
    activateEditor(groupId: string, tabId: string) {
      panels.showPanel('editor')
      documents.setActiveTab(groupId, tabId)
      documents.focusGroup(groupId)
    }
    closeEditors(editors: readonly SidebarOpenEditor[]) {
      if (editors.length) options.requestClose(editors.map(editor => editor.tabId))
    }
    revealInExplorer = requests.revealInExplorer
    get problems() {
      return options.problems()
    }
    get unusedFiles() {
      return unusedFiles()
    }
    importFiles = fileIntake.importFiles
    pickImportFiles = fileIntake.pickImport
    applyMutation = options.applyMutation
    get revealInFileManager() {
      return workspace.runtimeKind() === 'tauri' && workspace.project()?.origin === 'native'
        ? files.revealInFileManager
        : null
    }
    createTexture = creation.texture.show
    createStructure = creation.structure.show
    createJigsaw = creation.jigsaw.show
    createWorld = creation.world.show
    get gitStatus() {
      return git.gitStatus()
    }
    withFileGuard = options.withFileGuard
    findInFolder(path: string) {
      requests.focusSearch({ include: path ? `${path}/**` : null })
    }
  }
  const explorer: ExplorerHost = new ExplorerFiles()

  class SourceControlFiles extends ProjectBinding implements SourceControlHost {
    get git() {
      return workspace.project()?.git ?? null
    }
    get gitStatus() {
      return git.gitStatus()
    }
    get packRoots() {
      return config.packRoots()
    }
    resolveFileIcon = config.resolveProjectFileIcon
    subscribeProjectChange = workspace.subscribeProjectChange
    openFile = openFile
    revealInExplorer = requests.revealInExplorer
    applyMutation = options.applyMutation
    refreshGitStatus = git.refreshGitStatus
    openDiff = files.openGitDiff
    worktreeChanged = files.onGitWorktreeChanged
    withDirtyGuard = options.withDirtyGuard
    unsavedEditsNow(paths: readonly string[]) {
      return new DiscardedEdits(documents.unsavedWork.filesNow({ paths }))
    }
  }
  const sourceControl: SourceControlHost = new SourceControlFiles()

  class SearchFiles extends ProjectBinding implements SearchHost {
    openFile = openFile
    revealInExplorer = requests.revealInExplorer
    readText = readText
    search = {
      get loading() {
        return projectSearch.searchLoading()
      },
      get error() {
        return projectSearch.searchError()
      },
      get matches() {
        return projectSearch.searchMatches()
      },
      get seed() {
        return requests.searchSeed()
      },
      get includeSeed() {
        return requests.includeSeed()
      }
    }
    find = projectSearch.onProjectSearch
    replace = projectSearch.onProjectReplace
    clearSearch = projectSearch.clearProjectSearch
    async openMatch(match: ProjectSearchMatch, opening?: SidebarOpenOptions) {
      const operation = lifetime.capture()
      if (!operation) return
      try {
        await operation.run(() =>
          fileOpeners.openExplorerFile(match.path, {
            preview: opening?.preview ?? true,
            beside: beside(opening)
          })
        )
        await operation.run(() => options.revealPathInEditor(match.path, match.line, match.column))
      } catch (error) {
        if (operation.isCurrent()) throw error
      }
    }
  }
  const search: SearchHost = new SearchFiles()

  class WorldFiles extends ProjectBinding implements WorldsHost {
    get projectPath() {
      return explorer.projectPath
    }
    get worldRoots() {
      return options.worldRoots()
    }
    get refreshRevision() {
      return status.explorerRevision()
    }
    get runtimeKind() {
      return workspace.runtimeKind()
    }
    get revealInFileManager() {
      return explorer.revealInFileManager
    }
    get revealNativePath() {
      return workspace.runtimeKind() === 'tauri' ? files.revealNativePath : null
    }
    revealInExplorer = requests.revealInExplorer
    createWorld = creation.world.show
    createServerWorld = creation.world.showServer
    openServerPanel = showServerPanel
    previewWorld = fileOpeners.openWorldPreviewFile
    exportWorldTemplate = projectExport.exportTemplateAction
    exportWorld = projectExport.exportWorldAction
  }
  const worlds: WorldsHost = new WorldFiles()

  class ExtensionServices extends ProjectBinding implements ExtensionsHost {
    extensionHost = options.extensionHost
    withDirtyGuard = options.withDirtyGuard
  }
  const extensions: ExtensionsHost = new ExtensionServices()

  class AgentFiles extends ProjectBinding implements SidebarHost {
    get projectPath() {
      return explorer.projectPath
    }
    get activePath() {
      return status.activeFilePath()
    }
    get openEditors() {
      return openEditors()
    }
    openFile = openFile
    readText = readText
    listProjectFiles = explorer.listProjectFiles
    resolveFileIcon = config.resolveProjectFileIcon
    withFileGuard = options.withFileGuard
    withDirtyGuard = options.withDirtyGuard
    subscribeProjectChange = workspace.subscribeProjectChange
    refreshGitStatus = git.refreshGitStatus
    worktreeChanged = files.onGitWorktreeChanged
    showPane = requests.showPane
    editorSelection() {
      if (typeof document === 'undefined') return null
      const text = document.getSelection()?.toString().trim() ?? ''
      return text ? text.slice(0, 8000) : null
    }
  }
  const host: SidebarHost = new AgentFiles()

  return { host, explorer, search, sourceControl, worlds, extensions }
}
