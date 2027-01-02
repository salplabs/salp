import { createLifetime } from '~/shared/owner'
import type { MenuItem } from '@salplabs/ui'
import type { NavigationItem } from './navigation'
import type { BottomPanelDescriptor } from '~/workbench/output/bottomPanels'
import type { MinecraftAttention } from '~/minecraft/useLiveReload'
import type { Notifications } from './notifications/toasts'
import type { AgentView } from '~/workbench/agent/agentView'
import type { Notices } from './notifications/notices'
import type { UiExtensionHost } from '@salplabs/ide-extension-api'
import type { WindowsModel } from './windows/contracts'
import type { CommandBar } from './commandBar/commandBar'
import type { Output } from '~/workbench/output/output'
import type { Panels } from './sidebar/panels'
import type { EditorWorkspace } from '~/workbench/editor/group'
import type { ShellRegionId } from '@salplabs/ide-core/layout'
import type { SidebarHost } from './sidebar/sidebarHost'
import type { Explorer } from '~/workbench/explorer/explorer'
import type { WorkflowChoice, WorkflowRequest } from './workflows/contracts'

/** A menu of the menu bar. Its items are made when it opens, and follow their state while it is. */
type WorkbenchMenuGroup = {
  id: string
  label: string
  items: () => readonly (readonly MenuItem[])[]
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

/** Everything the shell shows. The session implements it with getters over its own signals. */
export type WorkbenchState = {
  restore: WorkbenchRestoreSnapshot
  hasEditor: boolean
  hasProject: boolean
  project: WorkbenchProject | null
  recentProjects: WorkbenchProject[]
  shortcuts: { quickOpen: string[]; build: string[]; newFile: string[] }
  dirtyCount: number
  runtimeKind: string
  platform: 'mac' | 'other'
  colorMode: 'light' | 'dark'
  windowStyle: Record<string, string | number>
  navigation: {
    railSide?: ShellRegionId
    activePanel: string
    primary: readonly NavigationItem[]
    footer: readonly NavigationItem[]
    mobile: readonly NavigationItem[]
    regions: Record<ShellRegionId, string | null>
    mobilePane: string | null
    mobileViewport: boolean
  }
  commandBar: CommandBar
  sidebar: SidebarHost | null
  workflows: WorkflowRequest[]
  explorer: Explorer | null
  panels: Panels | null
  outputContent: Output | null
  editor: EditorWorkspace | null
  menus: WorkbenchMenuGroup[]
  libraryVisible: boolean
  output: {
    open: boolean
    activeTab: string | null
    tabs: BottomPanelDescriptor[]
    size: number
    maximized: boolean
  }
  status: {
    cursor: { line: number; column: number } | null
    problems: { errors: number; warnings: number; infos: number }
    languageStatus: 'idle' | 'connecting' | 'ready' | 'error' | 'recovering'
    /** The server is ready, but computes and answers nothing meanwhile. */
    languageBusy: boolean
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
    finishedAt: number | null
  }
  /** What keeps builds from reloading Minecraft on this computer, as a button. */
  connectMinecraft: MinecraftAttention | null
  /** Minecraft on this computer has a world open that Salp can close. */
  canLeaveWorld: boolean
  /** Display keys of a chord's first stroke while its second is awaited. */
  pendingChord: string[] | null
  notices: Notices | null
}

export type WorkbenchCommands = {
  resolveWorkflow(id: number, choice: WorkflowChoice): void
  runAction(id: string): void
  selectNavigation(item: NavigationItem): void
  openMenu(id: string): void
  openRecentProject(id: string): void
  toggleSidebarRegion(region: ShellRegionId): void
  selectOutputTab(id: string): void
  setOutputMaximized(maximized: boolean): void
  setOutputSize(size: number): void
  windowControl(action: 'minimize' | 'maximize' | 'close'): void
}

export type WorkbenchOutlets = Record<
  'library' | 'sidebar' | 'sidebarRight' | 'editor' | 'output' | 'notices',
  HTMLElement
> & { outputActions?: HTMLElement }

export type WorkbenchHost = {
  /** Reads the session directly, so whoever reads a field follows that field alone. */
  readonly state: WorkbenchState
  commands: WorkbenchCommands
  windows?: WindowsModel
  notifications?: Notifications
  agent?: () => AgentView | null
  getUiExtensions?(): UiExtensionHost | null
}

/** The shell can remount while its session and extensions stay open. */
export function createWorkbenchHost(
  extensions: UiExtensionHost & { dispose(): void },
  mount: (extensions: UiExtensionHost) => WorkbenchHost
) {
  const scope = createLifetime(null)
  function dispose() {
    if (!scope.active) return
    try {
      scope.dispose()
    } finally {
      extensions.dispose()
    }
  }
  try {
    return { host: scope.run(() => mount(extensions)), dispose }
  } catch (cause) {
    dispose()
    throw cause
  }
}
