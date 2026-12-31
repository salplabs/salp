import { createMemo, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { classes, LoadingState } from '@salpland/ui'

/**
 * Shows a studio at once instead of panel by panel. It is built under the loading state, because
 * some of what the panels list is only known once the viewport has its canvas. When the studio
 * loads again later, it stays on screen.
 */
export function StudioOpening(props: { label: string; ready: boolean; children: JSX.Element }) {
  const isOpen = createMemo<boolean>(before => before || props.ready)
  return (
    <div class="relative flex size-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      {/* Transparent rather than hidden, so the studio can already take the focus. */}
      <div
        class={classes(
          'flex min-h-0 min-w-0 flex-1 flex-col',
          !isOpen() && 'pointer-events-none opacity-0'
        )}
      >
        {props.children}
      </div>
      <Show when={!isOpen()}>
        <LoadingState class="absolute inset-0" variant="fill" label={props.label} />
      </Show>
    </div>
  )
}
