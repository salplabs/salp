import { afterFirstPaint } from '../utils/afterFirstPaint'
import { ExtensionSurfaces } from '../extensions/ExtensionSurfaces'
import { createEffect, createMemo, createSignal, For, Show } from 'solid-js'
import type { WorkbenchHost, WorkbenchOutlets, WorkbenchState } from '../runtime/host'
import { SolidExplorer } from '../explorer/SolidExplorer'
import { NativePanels } from '../panels/NativePanels'
import type { NativePanelId } from '../panels/contracts'
import { SidebarPane } from './SidebarPane'

const PANES: NativePanelId[] = ['search', 'sourceControl', 'agent', 'worlds', 'extensions']
/** Moving a portal retains the panel's focus controller and local presentation state. */
export function NativeSidebarPanels(props: {
  state: WorkbenchState
  host: WorkbenchHost
  outlets: WorkbenchOutlets
}) {
  const parked = document.createElement('div')
  parked.hidden = true
  parked.dataset.salpNativeSidebarParking = ''
  const [visited, setVisited] = createSignal<ReadonlySet<string>>(new Set())
  const ready = () => props.state.ready && props.state.restore.phase === 'idle'
  const released = afterFirstPaint(ready)
  const visible = createMemo(() => {
    const navigation = props.state.navigation
    return navigation.mobileViewport
      ? [navigation.mobilePane]
      : [navigation.regions.left, navigation.regions.right]
  })
  const initial = createMemo<readonly (string | null)[] | undefined>(
    previous => previous ?? (ready() ? visible() : undefined)
  )
  // Only park views that actually mounted. A pane hidden before paint need never start.
  const admitted = (pane: string) =>
    visible().includes(pane) &&
    (released() ||
      props.state.sidebar?.focusRequest?.pane === pane ||
      (ready() && initial()?.includes(pane) === false))
  createEffect(
    () => visible().filter((pane): pane is string => !!pane && admitted(pane)),
    panes => {
      setVisited(prev =>
        panes.every(pane => prev.has(pane)) ? prev : new Set([...prev, ...panes])
      )
    }
  )
  const mount = (pane: string) => {
    const navigation = props.state.navigation
    const left = navigation.mobileViewport ? navigation.mobilePane : navigation.regions.left
    if (left === pane) return props.outlets.sidebar
    if (!navigation.mobileViewport && navigation.regions.right === pane)
      return props.outlets.sidebarRight
    return parked
  }
  const mounted = (pane: string) => visited().has(pane) || admitted(pane)
  return (
    <>
      {parked}
      <Show when={props.state.ready && props.host.getUiExtensions?.()}>
        {runtime => <ExtensionSurfaces runtime={runtime()} mount={mount} mounted={mounted} />}
      </Show>
      <SidebarPane mount={mount('explorer')}>
        <Show when={mounted('explorer') && props.state.explorer}>
          {explorer => <SolidExplorer explorer={explorer()} project={props.state.project} />}
        </Show>
      </SidebarPane>
      <For each={PANES}>
        {pane => (
          <SidebarPane mount={mount(pane)}>
            <Show when={mounted(pane) && props.state.ready && props.state.panels}>
              {panels => <NativePanels pane={pane} panels={panels()} />}
            </Show>
          </SidebarPane>
        )}
      </For>
    </>
  )
}
