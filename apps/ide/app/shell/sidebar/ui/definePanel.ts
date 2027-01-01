import type { Component } from 'solid-js'
import type { Pane } from '../sidebarPanes'
import type { PanelSession } from '../panels'
import { lazyPanel } from './lazyPanel'

export function definePanel<Id extends string, Model, Props extends object>(
  definition: Pane<Id> & {
    create(session: PanelSession): Model
    load(): Promise<Component<Props>>
    render(View: Component<Props>, model: () => Model): ReturnType<Component>
  }
) {
  const { load, render, ...pane } = definition
  const View = lazyPanel(load)
  return {
    ...pane,
    preload: View.preload,
    render: (props: { panels: Record<Id, Model> }) => render(View, () => props.panels[pane.id])
  }
}
