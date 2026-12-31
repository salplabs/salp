import { createMemo } from 'solid-js'
import { Portal, type JSX } from '@solidjs/web'
import { ViewShown } from '@salplabs/ui'

// A pane that waits keeps its layout, so showing it again costs about nothing. It waits below the
// shown one instead of with `pointer-events: none`, which its whole content would inherit. Browsers
// without `content-visibility` take it out of the layout.
const PANE =
  'absolute inset-0 flex flex-col data-parked:-z-1 data-parked:[content-visibility:hidden] not-supports-[content-visibility:hidden]:data-parked:hidden'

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
        <div class={PANE} data-parked={shown() ? undefined : ''}>
          {props.children}
        </div>
      </Portal>
    </ViewShown>
  )
}
