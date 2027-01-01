import { createEffect, type Component } from 'solid-js'
import { Dynamic } from '@solidjs/web'
import type { Panels } from '../panels'
import type { PanelId } from '../panelContracts'
import { sidebarPanels } from '~/session/workbench/sidebarPanels'

const views = new Map<
  string,
  { preload(): Promise<unknown>; render: Component<{ panels: Panels }> }
>(sidebarPanels.map(panel => [panel.id, panel]))
export const preloadPanel = (pane: string) => views.get(pane)?.preload()

export function SidebarPanel(props: { panels: Panels; pane: PanelId }) {
  // Start loading the view while its model is still loading.
  createEffect(
    () => props.pane,
    pane => void preloadPanel(pane)?.catch(() => {})
  )
  return <Dynamic component={views.get(props.pane)!.render} panels={props.panels} />
}
