import { For, onCleanup } from 'solid-js'
import { Portal } from '@solidjs/web'
import { ToolbarButton } from '@salplabs/ui'
import type { FlowPane } from '../../../app/features/flow/flowPane'

/** Buttons in the headers of cards, which the pane moves without Solid. */
export function FlowCardButtons(props: { pane: FlowPane }) {
  const { pane } = props
  return (
    <Portal mount={pane.buttons.layer}>
      <For each={pane.buttons.current.value}>
        {button => <CardButton pane={pane} button={button} />}
      </For>
    </Portal>
  )
}

function CardButton(props: { pane: FlowPane; button: number }) {
  const { pane, button } = props
  const isEdit = (button & 1) === 1
  let element!: HTMLDivElement
  onCleanup(() => pane.buttons.release(element))
  return (
    <div
      ref={next => {
        element = next
        pane.buttons.bind(button, next)
      }}
      class="absolute top-0 left-0 flex size-5 origin-top-left cursor-default items-center justify-center"
    >
      <ToolbarButton
        size="2xs"
        icon={isEdit ? 'pencil' : 'plus'}
        label={pane.buttons.labelOf(button)}
        tooltip={pane.buttons.actionOf(button)}
        // The canvas has keys for both, and a tab stop for each card would be too many.
        tabindex="-1"
        onClick={() => pane.pressButton(button)}
      />
    </div>
  )
}
