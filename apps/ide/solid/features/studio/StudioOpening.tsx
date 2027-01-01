import { createMemo, createSignal, onSettled, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { classes, LoadingState } from '@salplabs/ui'

/** A lookup that takes longer, or never answers, doesn't keep the studio closed. */
const LONGEST_WAIT_MS = 1000

/** Whether a studio shows. It opens once it is `ready` and stays open when it loads again. */
export function createStudioOpening(ready: () => boolean) {
  const [waitedLong, setWaitedLong] = createSignal(false)
  onSettled(() => {
    const timer = setTimeout(() => setWaitedLong(true), LONGEST_WAIT_MS)
    return () => clearTimeout(timer)
  })
  return createMemo<boolean>(before => before || ready() || waitedLong())
}

/**
 * Shows a studio at once instead of panel by panel. It is built under the loading state, because
 * some of what the panels list is only known once the viewport has its canvas.
 */
export function StudioOpening(props: { label: string; ready: boolean; children: JSX.Element }) {
  const isOpen = createStudioOpening(() => props.ready)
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
