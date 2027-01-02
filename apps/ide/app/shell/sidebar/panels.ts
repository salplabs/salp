import type { LatePart } from '~/shared/latePart'
import type { AgentController } from '~/workbench/agent/agentController'
import type { PanelDependencies } from './owner'
import type { SidebarHost } from './sidebarHost'
import type { ExtensionsHost } from '~/extensions/extensionsHost'
import type { WorldsHost } from '~/minecraft/worlds/worlds'
import type { SourceControlHost } from '~/workbench/sourceControl/sourceControlHost'
import type { SearchHost } from '~/workbench/search/searchHost'
import { sidebarPanels } from '~/session/workbench/sidebarPanels'

export type PanelSession = Omit<PanelDependencies, 'host'> & {
  /** Why the UI of an extension doesn't run, by its id. */
  uiErrors: () => Readonly<Record<string, string>>
  sidebar: {
    host: SidebarHost
    extensions: ExtensionsHost
    worlds: WorldsHost
    sourceControl: SourceControlHost
    search: SearchHost
  }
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
