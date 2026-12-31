import type { Accessor } from '@solidjs/signals'
import type { ShellRegionId } from '@salpland/ide-core/layout'
import type { SidebarPaneId } from '../utils/sidebarPanes'

type SidebarPanels = {
  regionPanes: Accessor<Record<ShellRegionId, SidebarPaneId | null>>
  isPaneVisible: (id: SidebarPaneId) => boolean
  regionReopenPane: (region: ShellRegionId) => SidebarPaneId | null
  showSidebar: (id: SidebarPaneId) => void
  hideSidebar: (id?: SidebarPaneId) => void
}

/** Opens and closes sidebar panes, alone or by the side they are on. */
export function useIdeSidebarLayout(options: {
  panels: SidebarPanels
  canOpen: (id: SidebarPaneId) => boolean
}) {
  const { panels } = options

  function openSidebarPane(id: SidebarPaneId) {
    if (options.canOpen(id)) panels.showSidebar(id)
  }

  function toggleSidebarPane(id: SidebarPaneId) {
    if (panels.isPaneVisible(id)) panels.hideSidebar(id)
    else openSidebarPane(id)
  }

  /** Hide a region's island, or reopen the pane it showed last. */
  function toggleSidebarRegion(region: ShellRegionId) {
    const open = panels.regionPanes()[region]
    if (open) return toggleSidebarPane(open)
    const pane = panels.regionReopenPane(region)
    if (pane) openSidebarPane(pane)
  }

  return { openSidebarPane, toggleSidebarPane, toggleSidebarRegion }
}
