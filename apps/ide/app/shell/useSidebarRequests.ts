import { createSignal } from '@solidjs/signals'
import { whenSettled } from '~/runtime/settled'
import type { SidebarPaneId } from '~/utils/sidebarPanes'

export type SidebarRequests = ReturnType<typeof useSidebarRequests>

/**
 * What the sidebar panes are asked to do. Each request has a new serial number, so that a pane also
 * answers the same request twice.
 */
export function useSidebarRequests(openPane: (id: SidebarPaneId) => void) {
  const [revealRequest, setRevealRequest] = createSignal<{ path: string; serial: number } | null>(
    null
  )
  const [focusRequest, setFocusRequest] = createSignal<{
    pane: SidebarPaneId
    serial: number
    section?: string
  } | null>(null)
  const [createRequest, setCreateRequest] = createSignal<{
    kind: 'file' | 'directory'
    serial: number
  } | null>(null)
  const [searchSeed, setSearchSeed] = createSignal<string | null>(null)
  const [includeSeed, setIncludeSeed] = createSignal<string | null>(null)
  let serial = 0

  function requestFocus(pane: SidebarPaneId, section?: string) {
    setFocusRequest(() => ({ pane, serial: ++serial, section }))
  }
  function showPane(id: SidebarPaneId, section?: string) {
    openPane(id)
    void whenSettled(() => requestFocus(id, section))
  }
  return {
    revealRequest,
    focusRequest,
    createRequest,
    searchSeed,
    includeSeed,
    requestFocus,
    /** Shows a pane and focuses it, or one section of it. */
    showPane,
    /** Shows a file or folder in the Explorer. */
    revealInExplorer(path: string) {
      openPane('explorer')
      setRevealRequest(() => ({ path, serial: ++serial }))
    },
    /** Shows the Search pane, optionally with a query and an include pattern. */
    focusSearch(options: { seed?: string | null; include?: string | null } = {}) {
      setSearchSeed(() => options.seed ?? null)
      setIncludeSeed(() => options.include ?? null)
      showPane('search')
    },
    /** Shows the Explorer and starts its inline create row. */
    requestCreate(kind: 'file' | 'directory') {
      openPane('explorer')
      void whenSettled(() => setCreateRequest(() => ({ kind, serial: ++serial })))
    }
  }
}
