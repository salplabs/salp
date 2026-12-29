import type { CommandResultList } from '@salpland/ui'
import type { CommandBarPaletteItem } from '~/components/commandBarItems'
import type { MinecraftAttention } from '~/composables/useLiveReload'
import type { NotificationServices } from '../notifications/contracts'
import type { AgentServices } from '../agent/contracts'
import type { WorkspaceNoticeAction, WorkspaceNoticesSnapshot } from '../notices/contracts'
import type { UiExtensionHost } from '@salpland/ide-extension-api'
import type { NativeWindowServices } from '../windows/contracts'
import type { NativeOutputCommands, NativeOutputSnapshot } from '../output/contracts'
import type { NativePanelsCommands, NativePanelsSnapshot } from '../panels/contracts'
import type { EditorWorkspaceServices, EditorWorkspaceSnapshot } from '../editor/contracts'
import type { ShellRegionId } from '@salpland/ide-core/layout'
import type { SidebarHostSnapshot, SidebarServices } from '../sidebar/contracts'
import type { ExplorerSnapshot, ExplorerCommands } from '../explorer/contracts'
import type { WorkflowChoice, WorkflowRequest } from '../workflows/contracts'
/** Plain, observable boundary between the Solid shell and the canonical session. */
export type WorkbenchNavigationItem = {
  id: string
  label: string
  icon?: string
  disabled: boolean
  active: boolean
  badge?: number
  kbds: string[]
  paneId?: string
  region?: ShellRegionId
  menu?: WorkbenchMenuItem[][]
}

export type WorkbenchMenuItem = {
  id: string
  /** The action behind the item; ids are positions and change with the menu. */
  actionId?: string
  label: string
  description?: string
  icon?: string
  disabled: boolean
  checked?: boolean
  tone?: string
  badge?: string
  badgeTone?: string
  kbds: string[]
  children?: WorkbenchMenuItem[][]
}

export type WorkbenchMenuGroup = { id: string; label: string; items: WorkbenchMenuItem[][] }
export type WorkbenchPanelTab = {
  id: string
  label: string
  icon?: string
  badge?: number
  badgeColor?: 'error' | 'warning' | 'neutral' | 'primary'
  status?: 'busy' | 'error' | 'warning' | 'success' | null
}

export type WorkbenchCommandBarItem = CommandBarPaletteItem
export type WorkbenchCommandBarSnapshot = {
  open: boolean
  mode: 'commands' | 'quickOpen'
  query: string
  scope: 'files' | 'symbols' | 'workspaceSymbols' | 'features' | 'commands'
  loading: boolean
  error?: string | null
  hasProject: boolean
  items: CommandResultList<WorkbenchCommandBarItem>
  fileSource?: 'all' | 'project' | 'vanilla'
  featureTypes?: { kind: string; label: string; icon: string; selected: boolean }[]
  /** How a project file looks. Reactive, so only the rows that read it follow a change. */
  fileIcon(path: string): { icon: string; color?: string }
}

export type WorkbenchProject = {
  id: string
  name: string
  icon?: { url: string; pixelated: boolean }
}

/**
 * The initial workspace restore, rendered in place instead of behind a splash.
 * `opening`: the saved project is opening; `tabs`: it is open and its saved
 * editor layout is restoring. `project` names the project being restored.
 */
export type WorkbenchRestoreSnapshot = {
  phase: 'idle' | 'opening' | 'tabs'
  project: { id: string; name: string } | null
}

export type WorkbenchShellSnapshot = {
  ready: boolean
  restore: WorkbenchRestoreSnapshot
  hasEditor: boolean
  hasProject: boolean
  project: WorkbenchProject | null
  recentProjects: WorkbenchProject[]
  agent: { running: boolean }
  shortcuts: { quickOpen: string[]; build: string[] }
  dirtyCount: number
  runtimeKind: string
  platform: 'mac' | 'other'
  colorMode: 'light' | 'dark'
  windowStyle: Record<string, string | number>
  navigation: {
    railSide?: ShellRegionId
    activePanel: string
    primary: WorkbenchNavigationItem[]
    footer: WorkbenchNavigationItem[]
    mobile: WorkbenchNavigationItem[]
    regions: Record<ShellRegionId, string | null>
    activePane: string | null
    mobilePane: string | null
    collapsed: boolean
    mobileViewport: boolean
  }
  commandBar: WorkbenchCommandBarSnapshot
  sidebar: SidebarHostSnapshot | null
  workflows: WorkflowRequest[]
  explorer: ExplorerSnapshot | null
  panels: NativePanelsSnapshot | null
  outputContent: NativeOutputSnapshot | null
  editor: EditorWorkspaceSnapshot | null
  menus: WorkbenchMenuGroup[]
  library: { visible: boolean; loading: boolean; error: string | null }
  output: {
    open: boolean
    activeTab: string | null
    tabs: WorkbenchPanelTab[]
    size: number
    maximized: boolean
  }
  status: {
    path: string | null
    language: string | null
    cursor: { line: number; column: number } | null
    problems: { errors: number; warnings: number; infos: number }
    languageStatus: 'idle' | 'connecting' | 'ready' | 'error' | 'recovering'
    languageError: string | null
    indexing: { percentage: number | null; message: string | null; label?: string } | null
    branch: string | null
    gitChanges: number
    hints: Array<{ id: string; label: string; keys?: string[]; icon?: string; group?: string }>
  }
  build: {
    elapsedMs: number
    busy: boolean
    phase: string
    mode: 'debug' | 'production'
    profile: string
    /** The agent thread whose changes builds use in place of the project. */
    tested: string | null
    /** Saves rebuild the project (watch mode). */
    watching: boolean
    /** Build downloads what the profile exports, as browsers can't reach Minecraft. */
    exports: boolean
    /** The last download Build stands for here, and whether a save changed the project since. */
    exported: { at: number; outdated: boolean } | null
    progress: string | null
    error: string | null
    finishedAt: number | null
  }
  /** What keeps builds from reloading Minecraft on this computer, as a button. */
  connectMinecraft: MinecraftAttention | null
  /** Minecraft on this computer has a world open that Salp can close. */
  canLeaveWorld: boolean
  /** Display keys of a chord's first stroke while its second is awaited. */
  pendingChord: string[] | null
  notices: WorkspaceNoticesSnapshot | null
}

export type WorkbenchCommands = ExplorerCommands & {
  runNoticeAction(action: WorkspaceNoticeAction): void
  resolveWorkflow(id: number, choice: WorkflowChoice): void
  runAction(id: string): void
  selectNavigation(id: string): void
  runMenuItem(id: string): void
  openMenu(id: string): void
  openFolder(): void
  showLibrary(): void
  openSettings(): void
  setCommandFileSource(source: 'all' | 'project' | 'vanilla'): void
  setCommandFeatureType(kind: string | null, selected: boolean): void
  setCommandQuery(query: string): void
  setCommandOpen(open: boolean): void
  selectCommandItem(id: string): void
  commandBarAfterClose(): void
  openCommandPalette(mode?: 'commands' | 'quickOpen'): void
  toggleColorMode(): void
  runBuild(): void
  /** Build the project again instead of a thread's changes. */
  stopTesting(): void
  cancelBuild(): void
  summonAgent(): void
  openRecentProject(id: string): void
  toggleSidebarRegion(region: ShellRegionId): void
  moveSidebarPane(pane: string, region: ShellRegionId): void
  setBuildProfile(profile: string): void
  toggleOutput(): void
  selectOutputTab(id: string): void
  setOutputMaximized(maximized: boolean): void
  setOutputSize(size: number): void
  setSidebarCollapsed(collapsed: boolean): void
  showProblems(): void
  restartLanguage(): void
  showLanguageLog(): void
  copyLanguageReport(): void
  windowControl(action: 'minimize' | 'maximize' | 'close'): void
}

export type WorkbenchOutlets = Record<
  'library' | 'sidebar' | 'sidebarRight' | 'editor' | 'output' | 'notices',
  HTMLElement
> & { outputActions?: HTMLElement }

export type WorkbenchHost = {
  getSnapshot(): WorkbenchShellSnapshot
  /** Listeners get the parts that changed, or nothing if any of them may have. */
  subscribe(listener: (changed?: Partial<WorkbenchShellSnapshot>) => void): () => void
  commands: WorkbenchCommands
  getSidebarServices?(): SidebarServices | null
  getPanelCommands?(): NativePanelsCommands | null
  getOutputCommands?(): NativeOutputCommands | null
  getEditorServices?(): EditorWorkspaceServices | null
  getWindowServices?(): NativeWindowServices | null
  getNotificationServices?(): NotificationServices | null
  getAgentServices?(): AgentServices | null
  getUiExtensions?(): UiExtensionHost | null
}

export type WorkbenchSessionServices = {
  notifications?: NotificationServices
  agent?: AgentServices
  windows?: NativeWindowServices
  panels?: NativePanelsCommands
  editor?: EditorWorkspaceServices
  output?: NativeOutputCommands
}

/** Only the canonical session bridge publishes state and installs command implementations. */
export type WorkbenchHostController = WorkbenchHost & {
  configureUiExtensions?(runtime: UiExtensionHost): void
  publish(snapshot: WorkbenchShellSnapshot): void
  /** Replaces some parts, so that what changes with every key does not touch the others. */
  update(changed: Partial<WorkbenchShellSnapshot>): void
  attach(
    commands: WorkbenchCommands,
    sidebarServices?: SidebarServices,
    services?: WorkbenchSessionServices
  ): () => void
}
