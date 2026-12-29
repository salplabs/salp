import {
  createContext,
  createEffect,
  onSettled,
  untrack,
  useContext,
  type ParentProps
} from 'solid-js'
import type { SidebarHost } from '~/shared/sidebarHost'

type FocusRequest = NonNullable<SidebarHost['focusRequest']>
type Focus = (request: FocusRequest) => void
const SidebarContext = createContext<(pane: string, focus: Focus) => () => void>()

/** Hands a request for keyboard focus to its panel, once and as soon as the panel is there. */
export function SolidSidebarProvider(
  props: ParentProps<{ request: FocusRequest | null | undefined }>
) {
  const panels = new Map<string, Focus>()
  const applied = new Map<string, number>()
  const request = () => props.request ?? null
  const apply = (request: FocusRequest | null) => {
    const focus = request && panels.get(request.pane)
    if (!focus || applied.get(request.pane) === request.serial) return
    applied.set(request.pane, request.serial)
    // Panels read their current state to act on a request; it is not a dependency.
    untrack(() => focus(request))
  }
  const register = (pane: string, focus: Focus) => {
    panels.set(pane, focus)
    apply(untrack(request))
    return () => {
      if (panels.get(pane) === focus) panels.delete(pane)
    }
  }
  createEffect(request, apply)
  return <SidebarContext value={register}>{props.children}</SidebarContext>
}

export function useSidebarPanelFocus(pane: string, focus: Focus) {
  const register = useContext(SidebarContext)
  onSettled(() => register(pane, focus))
}
