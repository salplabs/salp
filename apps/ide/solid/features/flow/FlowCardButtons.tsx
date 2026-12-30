import { For, onCleanup } from 'solid-js'
import { Portal } from '@solidjs/web'
import { ToolbarButton } from '@salpland/ui'
import type { FlowPane } from '../../../app/features/flow/flowPane'

/** Buttons in the headers of cards, which the pane moves without Solid. */
export function FlowCardButtons(props: { pane: FlowPane }) {
  const { pane } = props
  return (
    <Portal mount={pane.buttonLayer}>
      <For each={pane.buttons.value}>{button => <CardButton pane={pane} button={button} />}</For>
    </Portal>
  )
}

function CardButton(props: { pane: FlowPane; button: number }) {
  const { pane, button } = props
  const isEdit = (button & 1) === 1
  const tooltip = isEdit
    ? 'Edit component'
    : pane.isEvent(button >> 1)
      ? 'Add response'
      : 'Add component'
  let element!: HTMLDivElement
  onCleanup(() => pane.releaseButton(element))
  return (
    <div
      ref={next => {
        element = next
        pane.bindButton(button, next)
      }}
      class="absolute top-0 left-0 flex size-5 origin-top-left cursor-default items-center justify-center"
    >
      <ToolbarButton
        size="2xs"
        icon={isEdit ? 'pencil' : 'plus'}
        label={pane.buttonLabel(button)}
        tooltip={tooltip}
        // The canvas has keys for both, and a tab stop for each card would be too many.
        tabindex="-1"
        onClick={() => pane.pressButton(button)}
      />
    </div>
  )
}
