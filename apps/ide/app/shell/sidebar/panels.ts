import type { LatePart } from '~/shared/latePart'
import type { AgentController } from '~/workbench/agent/agentController'
import type { PanelDependencies } from './owner'
import type { createSidebar } from '~/session/sidebar'
import { sidebarPanels } from '~/session/workbench/sidebarPanels'

export type PanelSession = Omit<PanelDependencies, 'host'> & {
  uiExtensions?: import('@salplabs/ide-extension-api').UiExtensionHost | null
  sidebar: ReturnType<typeof createSidebar>
  agent: LatePart<AgentController>
  visible: () => readonly (string | null)[]
}

export type Panels = {
  [Panel in (typeof sidebarPanels)[number] as Panel['id']]: ReturnType<Panel['create']>
}

/** Models live as long as the session, including while their views are parked. */
export function createPanels(session: PanelSession): Panels {
  return Object.fromEntries(sidebarPanels.map(panel => [panel.id, panel.create(session)])) as Panels
}
