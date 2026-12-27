import { Accessor, Signal } from '@solidjs/signals'
import type { NotificationServices } from '../../notifications/contracts'
import type { AgentServices } from '../../agent/contracts'
import type { useWorkbenchNotices } from '../noticeBridge'
import type { NativeWindowServices } from '../../windows/contracts'

import type { useIdeIndexPage } from '~/pages/useIdeIndexPage'
import type { useColorMode } from '~/composables/useColorMode'
import type { useWorkbenchCommandBar } from '../commandBarBridge'
import type { useWorkbenchExplorer } from '../explorerBridge'
import type { useWorkbenchSidebar } from '../sidebarBridge'
import type { useWorkbenchWorkflows } from '../workflowBridge'
import type { useWorkbenchPanels } from '../panels'
import type { useWorkbenchOutput } from '../output'
import type { useWorkbenchEditorWorkspace } from '../editor/bridge'
import type { createSessionMenus } from './menus'
import type { WorkbenchHostController } from '../host'
import type { SidebarPaneId } from '~/utils/sidebarPanes'

type WorkbenchPage = ReturnType<typeof useIdeIndexPage>
export type SessionContext = ReturnType<typeof createSessionMenus> & {
  notices: ReturnType<typeof useWorkbenchNotices>
  notifications: NotificationServices
  agent: AgentServices
  windows: NativeWindowServices
  page: WorkbenchPage
  host: WorkbenchHostController
  commandBridge: ReturnType<typeof useWorkbenchCommandBar>
  explorerBridge: ReturnType<typeof useWorkbenchExplorer>
  sidebarBridge: ReturnType<typeof useWorkbenchSidebar>
  workflows: ReturnType<typeof useWorkbenchWorkflows>
  panels: ReturnType<typeof useWorkbenchPanels>
  outputBridge: ReturnType<typeof useWorkbenchOutput>
  editorBridge: ReturnType<typeof useWorkbenchEditorWorkspace>
  colorMode: ReturnType<typeof useColorMode>
  activeSidebarPane: Accessor<SidebarPaneId | null>
  keybindRevision: Signal<number>
  buildTick: Signal<number>
  safely: (operation: () => unknown) => void
}
