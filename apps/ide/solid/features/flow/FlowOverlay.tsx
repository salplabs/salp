import { onCleanup } from 'solid-js'
import type { JSX } from '@solidjs/web'
import type { FlowPane } from '../../../app/features/flow/flowPane'

/** Something that floats at a place of the canvas, which the pane moves without Solid. */
export function FlowOverlay(props: {
  pane: FlowPane
  label: string
  class?: string
  children: JSX.Element
}) {
  const { pane } = props
  let overlay!: HTMLDivElement
  onCleanup(() => pane.overlays.release(overlay))
  return (
    <div
      ref={element => {
        overlay = element
        pane.overlays.bind(element)
      }}
      role="dialog"
      aria-label={props.label}
      class={`absolute top-0 left-0 z-30 ${props.class ?? ''}`}
      onContextMenu={event => event.stopPropagation()}
      onKeyDown={event => {
        event.stopPropagation()
        if (event.key !== 'Escape' || event.defaultPrevented) return
        event.preventDefault()
        pane.overlays.close()
      }}
    >
      {props.children}
    </div>
  )
}
