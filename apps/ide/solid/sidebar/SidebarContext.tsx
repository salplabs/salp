import {
  createContext,
  createEffect,
  createMemo,
  onSettled,
  untrack,
  useContext,
  type ParentProps
} from 'solid-js'
import type { SidebarHostSnapshot } from './contracts'

type SidebarFocusRequest = NonNullable<SidebarHostSnapshot['focusRequest']>
type SidebarPanelApi = { focus(request: SidebarFocusRequest): void }
export type SolidSidebarHost = {
  readonly state: SidebarHostSnapshot | null
  registerPanel(id: string, api: SidebarPanelApi): () => void
}
const SidebarContext = createContext<SolidSidebarHost>()

/** One context for all native sidebar panels, backed by the existing session. */
export function SolidSidebarProvider(props: ParentProps<{ state: SidebarHostSnapshot | null }>) {
  const panels = new Map<string, SidebarPanelApi>()
  const applied = new Map<string, number>()
  let disposed = false
  const focusRequest = createMemo(
    () => {
      const request = props.state?.focusRequest
      return request
        ? { pane: request.pane, serial: request.serial, section: request.section }
        : null
    },
    { equals: (first, second) => first?.pane === second?.pane && first?.serial === second?.serial }
  )
  const applyFocus = (request: SidebarHostSnapshot['focusRequest']) => {
    if (disposed || !request || applied.get(request.pane) === request.serial) return
    const panel = panels.get(request.pane)
    if (!panel) return
    applied.set(request.pane, request.serial)
    // Panels read their current state to act on a request; it is not a dependency.
    untrack(() => panel.focus(request))
  }
  const host: SolidSidebarHost = {
    get state() {
      return props.state
    },
    registerPanel(id, api) {
      if (disposed) return () => {}
      panels.set(id, api)
      applyFocus(untrack(focusRequest))
      return () => {
        if (panels.get(id) === api) panels.delete(id)
      }
    }
  }
  createEffect(focusRequest, applyFocus)
  onSettled(() => () => {
    disposed = true
    panels.clear()
    applied.clear()
  })
  return <SidebarContext value={host}>{props.children}</SidebarContext>
}
export function useSolidSidebarHost(): SolidSidebarHost {
  return useContext(SidebarContext)
}
export function useSidebarPanelFocus(id: string, focus: (request: SidebarFocusRequest) => void) {
  const host = useSolidSidebarHost()
  onSettled(() => host.registerPanel(id, { focus }))
}
