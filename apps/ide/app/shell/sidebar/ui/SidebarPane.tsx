import { createMemo } from 'solid-js'
import { Portal, type JSX } from '@solidjs/web'
import { ViewShown } from '@salplabs/ui'
import { PARKED_VIEW } from '~/workbench/editor/ui/parkedView'

/**
 * A sidebar view in the outlet that shows it. Parked, it waits unseen in the last one. A portal
 * takes its content out of the page and puts it back whenever anything that `mount` reads changes,
 * so it only sees the outlet itself.
 */
export function SidebarPane(props: { mount: HTMLElement; children: JSX.Element }) {
  const shown = createMemo(() => !props.mount.hidden)
  const outlet = createMemo<HTMLElement>(last => (last && !shown() ? last : props.mount))
  return (
    <ViewShown value={shown}>
      <Portal mount={outlet()}>
        <div class={PARKED_VIEW} data-parked={shown() ? undefined : ''}>
          {props.children}
        </div>
      </Portal>
    </ViewShown>
  )
}
