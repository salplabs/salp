import type { Accessor } from '@solidjs/signals'
import type { Notifications } from '../notifications'
import type { AgentServices } from '../../agent/contracts'
import type { Notices } from '../notices'
import type { Windows } from '../../windows/contracts'

import type { useIdeIndexPage } from '~/pages/useIdeIndexPage'
import type { useColorMode } from '~/composables/useColorMode'
import type { CommandBar } from '../commandBar'
import type { useWorkbenchExplorer } from '../explorerBridge'
import type { useWorkbenchWorkflows } from '../workflowBridge'
import type { Panels } from '../panels'
import type { Output } from '../output'
import type { useWorkbenchEditorWorkspace } from '../editor/bridge'
import type { WorkbenchHostController } from '../host'
import type { SidebarPaneId } from '~/utils/sidebarPanes'

type WorkbenchPage = ReturnType<typeof useIdeIndexPage>
export type SessionContext = {
  notices: Notices
  notifications: Notifications
  agent: AgentServices
  windows: Windows
  page: WorkbenchPage
  host: WorkbenchHostController
  commandBar: CommandBar
  explorerBridge: ReturnType<typeof useWorkbenchExplorer>
  workflows: ReturnType<typeof useWorkbenchWorkflows>
  panels: Panels
  outputContent: Output
  editorBridge: ReturnType<typeof useWorkbenchEditorWorkspace>
  colorMode: ReturnType<typeof useColorMode>
  activeSidebarPane: Accessor<SidebarPaneId | null>
  safely: (operation: () => unknown) => void
}
