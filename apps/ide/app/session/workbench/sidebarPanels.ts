import { searchPanel } from '~/workbench/search/ui/sidebar'
import { sourceControlPanel } from '~/workbench/sourceControl/ui/sidebar'
import { agentPanel } from '~/workbench/agent/ui/sidebar'
import { worldsPanel } from '~/minecraft/worlds/ui/sidebar'
import { extensionsPanel } from '~/extensions/ui/sidebar'

export const sidebarPanels = [
  searchPanel,
  sourceControlPanel,
  agentPanel,
  worldsPanel,
  extensionsPanel
] as const
