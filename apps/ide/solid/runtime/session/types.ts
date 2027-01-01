import type { LatePart } from '~/runtime/latePart'
import type { Notifications } from '../notifications'
import type { AgentView } from '../agent/agentView'
import type { Notices } from '../notices'
import type { Windows } from '../../windows/contracts'

import type { useIdeIndexPage } from '~/pages/useIdeIndexPage'
import type { useColorMode } from '~/composables/useColorMode'
import type { CommandBar } from '../commandBar'
import type { Explorer } from '../explorer'
import type { useWorkbenchWorkflows } from '../workflowBridge'
import type { Panels } from '../panels'
import type { Output } from '../output'
import type { EditorWorkspace } from '../editor/group'
import type { WorkbenchHostController } from '../host'
import type { WorkbenchRestorePlan } from './restorePlan'

type WorkbenchPage = ReturnType<typeof useIdeIndexPage>
export type SessionContext = {
  notices: Notices
  notifications: Notifications
  agent: LatePart<AgentView>
  windows: Windows
  page: WorkbenchPage
  host: WorkbenchHostController
  commandBar: CommandBar
  explorer: Explorer
  workflows: ReturnType<typeof useWorkbenchWorkflows>
  panels: Panels
  outputContent: Output
  editorWorkspace: () => EditorWorkspace | null
  colorMode: ReturnType<typeof useColorMode>
  /** What was open in the project that opens by itself. */
  savedPlan: WorkbenchRestorePlan | null
  safely: (operation: () => unknown) => void
}
