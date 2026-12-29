import { createMemo } from 'solid-js'
import { Portal, type JSX } from '@solidjs/web'
import { ViewShown } from '@salpland/ui'

/**
 * A sidebar view in the outlet that shows it, or parked in a hidden one. A portal takes its content
 * out of the page and puts it back whenever anything that `mount` reads changes, so it only sees
 * the outlet itself.
 */
export function SidebarPane(props: { mount: HTMLElement; children: JSX.Element }) {
  const mount = createMemo(() => props.mount)
  return (
    <ViewShown value={() => !mount().hidden}>
      <Portal mount={mount()}>{props.children}</Portal>
    </ViewShown>
  )
}
