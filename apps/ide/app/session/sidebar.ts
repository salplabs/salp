import type { useProjectSearch } from '~/workbench/search/useProjectSearch'
import type { EditorCommands } from '~/workbench/editor/editorCommands'
import type { useGitStatus } from '~/workbench/sourceControl/useGitStatus'
import type { FileWorkspace, ActiveWorkspace } from './fileWorkspace'
import type { useProjectExport } from '~/builds/useProjectExport'
import { createMemo } from '@solidjs/signals'
import type {
  SidebarHost,
  SidebarOpenEditor,
  SidebarOpenOptions
} from '~/shell/sidebar/sidebarHost'
import type { ExplorerHost } from '~/workbench/explorer/explorerHost'
import type { SourceControlHost } from '~/workbench/sourceControl/sourceControlHost'
import type { SearchHost } from '~/workbench/search/searchHost'
import type { WorldsHost } from '~/minecraft/worlds/worlds'
import type { ExtensionsHost } from '~/extensions/extensionsHost'
import { sameItems } from '~/shared/shallowEqual'
import { DiscardedEdits } from '~/workbench/resources/discardedEdits'
import type { ProjectSearchMatch } from '@salplabs/ide-runtime/protocol'
import { useUnusedFiles } from '~/files/useUnusedFiles'
import { preferenceSnapshot } from '~/settings/preferences'
import type { Layout } from './layout'
import type { createCreation } from './creation'
import type { ProjectScope, ProjectServices } from './project'

export function createSidebar(
  project: ProjectScope & Pick<ProjectServices, 'config'>,
  layout: Pick<Layout, 'panels' | 'requests' | 'panelLayout' | 'sidebarLayout'>,
  access: Omit<FileWorkspace, 'editorFiles'>,
  options: Pick<ExplorerHost, 'featureGroups' | 'duplicateFeature' | 'vanillaImport'> & {
    git: Pick<ReturnType<typeof useGitStatus>, 'gitStatus' | 'refreshGitStatus'>
    activeFilePath(): string | null
    projectSearch: ReturnType<typeof useProjectSearch>
    revealPath: EditorCommands['revealPath']
    fileIntake: ActiveWorkspace['fileIntake']
    worldRoots(): readonly string[]
    problems(): ExplorerHost['problems']
    extensions: Pick<ExtensionsHost, 'installed' | 'prompts'>
    projectExport: Pick<
      ReturnType<typeof useProjectExport>,
      'exportTemplateAction' | 'exportWorldAction'
    >
    creation: ReturnType<typeof createCreation>
  }
) {
  const { workspace, documents, lifetime, config } = project
  const {
    panels,
    requests,
    panelLayout: { showServerPanel },
    sidebarLayout: { setClipboardTarget }
  } = layout
  const {
    files,
    fileOpeners,
    projectFiles,
    previewServices,
    mutations,
    projectDocuments: { closing }
  } = access
  const { activeFilePath, git, fileIntake, projectSearch, revealPath } = options
  const { projectExport, creation } = options
  const unusedFiles = useUnusedFiles({
    enabled: () => preferenceSnapshot().explorerUnusedHints,
    visible: () => panels.isPaneVisible('explorer'),
    project: workspace.project,
    revision: previewServices.unusedRevision,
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
    readonly openers = documents.editors.openers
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
      return projectFiles.revision()
    }
    revisionNow = projectFiles.revisionNow
    async listProjectFiles() {
      const operation = lifetime.capture()
      return operation ? operation.run(() => projectFiles.listShown()) : []
    }
    resolveFileIcon = config.resolveProjectFileIcon
    get activePath() {
      return activeFilePath()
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
    setClipboardTarget = setClipboardTarget
    activateEditor(groupId: string, tabId: string) {
      panels.showPanel('editor')
      documents.setActiveTab(groupId, tabId)
      documents.focusGroup(groupId)
    }
    closeEditors(editors: readonly SidebarOpenEditor[]) {
      if (editors.length) closing.request(editors.map(editor => editor.tabId))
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
    applyMutation = mutations.applyUserMutation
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
    withFileGuard = closing.withFileGuard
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
    applyMutation = mutations.applyUserMutation
    refreshGitStatus = git.refreshGitStatus
    openDiff = files.openGitDiff
    worktreeChanged = files.onGitWorktreeChanged
    withDirtyGuard = closing.withDirtyGuard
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
        await operation.run(() => revealPath(match.path, match.line, match.column))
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
      return projectFiles.revision()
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
    installed = options.extensions.installed
    prompts = options.extensions.prompts
    withDirtyGuard = closing.withDirtyGuard
  }
  const extensions: ExtensionsHost = new ExtensionServices()

  class AgentFiles extends ProjectBinding implements SidebarHost {
    get projectPath() {
      return explorer.projectPath
    }
    get activePath() {
      return activeFilePath()
    }
    get openEditors() {
      return openEditors()
    }
    openFile = openFile
    readText = readText
    listProjectFiles = explorer.listProjectFiles
    resolveFileIcon = config.resolveProjectFileIcon
    withFileGuard = closing.withFileGuard
    withDirtyGuard = closing.withDirtyGuard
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

  return {
    savedGroups: access.savedTabGroups,
    host,
    explorer,
    search,
    sourceControl,
    worlds,
    extensions
  }
}
