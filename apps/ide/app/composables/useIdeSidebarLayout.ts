import { Accessor, createEffect, createSignal, untrack } from '@solidjs/signals'
import { whenSettled } from '~/runtime/settled'

import type { ShellRegionId } from '@salpland/ide-core/layout'
import { readStored, writeStored, type PersistentStorage } from '../utils/persistentStorage'
import type { SidebarPaneId as IdeSidebarPaneId } from '../utils/sidebarPanes'

export type { SidebarPaneId as IdeSidebarPaneId } from '../utils/sidebarPanes'

type SidebarPanels = {
  regionPanes: Accessor<Record<ShellRegionId, IdeSidebarPaneId | null>>
  isPaneVisible: (id: IdeSidebarPaneId) => boolean
  paneRegion: (id: IdeSidebarPaneId) => ShellRegionId
  regionReopenPane: (region: ShellRegionId) => IdeSidebarPaneId | null
  showSidebar: (id: IdeSidebarPaneId) => void
  hideSidebar: (id?: IdeSidebarPaneId) => void
}

const REGIONS: ShellRegionId[] = ['left', 'right']

/**
 * Sidebar open/collapse persistence for both island regions, extracted from
 * the IDE shell so the application composition owns less layout policy. Dragging an
 * island below its minimum width hides its pane.
 */
export function useIdeSidebarLayout(options: {
  panels: SidebarPanels
  persistentStorage: PersistentStorage | null
  storageKey: (region: ShellRegionId) => string
  canOpen: (id: IdeSidebarPaneId) => boolean
}) {
  const sidebarCollapsed = createSignal<Partial<Record<IdeSidebarPaneId, boolean>>>({})
  const ignoreSidebarCollapse = createSignal(false)

  function prepareSidebarOpen(id: IdeSidebarPaneId) {
    try {
      const key = options.storageKey(options.panels.paneRegion(id))
      const raw = readStored(options.persistentStorage, key)
      if (raw) {
        const data = JSON.parse(raw) as { size?: number; collapsed?: boolean }
        writeStored(options.persistentStorage, key, JSON.stringify({ ...data, collapsed: false }))
      }
    } catch {
      // ignore corrupt layout storage
    }
    sidebarCollapsed[1](() => ({ ...sidebarCollapsed[0](), [id]: false }))
  }

  for (const region of REGIONS) {
    createEffect(
      () =>
        (() => {
          const id = options.panels.regionPanes()[region]
          return id ? !!sidebarCollapsed[0]()[id] : false
        })(),
      (_nativeNext, _nativePrevious) => {
        untrack(() => {
          const collapsed = _nativeNext

          if (untrack(ignoreSidebarCollapse[0]) || !collapsed) return
          const id = options.panels.regionPanes()[region]
          if (!id) return
          options.panels.hideSidebar(id)
          sidebarCollapsed[1](() => ({ ...sidebarCollapsed[0](), [id]: false }))
        })
      },
      { defer: true }
    )
  }

  function openSidebarPane(id: IdeSidebarPaneId) {
    if (!options.canOpen(id)) return
    ignoreSidebarCollapse[1](() => true)
    prepareSidebarOpen(id)
    options.panels.showSidebar(id)
    void whenSettled(() => {
      sidebarCollapsed[1](() => ({ ...sidebarCollapsed[0](), [id]: false }))
      ignoreSidebarCollapse[1](() => false)
    })
  }

  function toggleSidebarPane(id: IdeSidebarPaneId) {
    if (options.panels.isPaneVisible(id)) {
      options.panels.hideSidebar(id)
      sidebarCollapsed[1](() => ({ ...sidebarCollapsed[0](), [id]: false }))
      return
    }
    openSidebarPane(id)
  }

  /** Hide a region's island, or reopen the pane it showed last. */
  function toggleSidebarRegion(region: ShellRegionId) {
    const open = options.panels.regionPanes()[region]
    if (open) {
      toggleSidebarPane(open)
      return
    }
    const pane = options.panels.regionReopenPane(region)
    if (pane) openSidebarPane(pane)
  }

  function onSidebarCollapsedUpdate(id: IdeSidebarPaneId, collapsed: boolean) {
    sidebarCollapsed[1](() => ({ ...sidebarCollapsed[0](), [id]: collapsed }))
  }

  return {
    sidebarCollapsed,
    openSidebarPane,
    toggleSidebarPane,
    toggleSidebarRegion,
    onSidebarCollapsedUpdate
  }
}
