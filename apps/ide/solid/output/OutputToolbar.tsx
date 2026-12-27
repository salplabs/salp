import { Show } from 'solid-js'
import { Portal } from '@solidjs/web'
import { SectionActions, type SidebarAction } from '@salpland/ui'
import { useOutput } from './OutputContext'

export function OutputToolbar(props: { id: string; actions: readonly SidebarAction[] }) {
  const context = useOutput()
  return (
    <Show when={context.active(props.id) && context.toolbar()}>
      {target => (
        <Portal mount={target() as HTMLElement}>
          <SectionActions actions={props.actions} menuLabel={`${props.id} actions`} />
        </Portal>
      )}
    </Show>
  )
}
