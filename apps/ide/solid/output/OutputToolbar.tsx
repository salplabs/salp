import { Show } from 'solid-js'
import { Portal, type JSX } from '@solidjs/web'
import { SectionActions, type SidebarAction } from '@salpland/ui'
import { useOutput } from './OutputContext'

export function OutputToolbar(props: { id: string; actions: readonly SidebarAction[] }) {
  return (
    <OutputToolbarSlot id={props.id}>
      <SectionActions actions={props.actions} menuLabel={`${props.id} actions`} />
    </OutputToolbarSlot>
  )
}

export function OutputToolbarSlot(props: { id: string; children: JSX.Element }) {
  const context = useOutput()
  return (
    <Show when={context.active(props.id) && context.toolbar()}>
      {target => <Portal mount={target() as HTMLElement}>{props.children}</Portal>}
    </Show>
  )
}
