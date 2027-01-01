import { Show } from 'solid-js'
import { Button, Empty, LoadingState } from '@salplabs/ui'
import type { EditorPane } from '~/workbench/editor/editorPane'

/** Shows that an editor still loads, or why it did not open. */
export function PaneStatus(props: { pane: EditorPane | null }) {
  const failure = () => (props.pane?.type === 'error' ? props.pane : null)
  return (
    <>
      <Show when={props.pane?.type === 'loading'}>
        <LoadingState class="absolute inset-0" variant="fill" label="Loading editor…" />
      </Show>
      <Show when={failure()}>
        {failure => (
          <Empty
            class="absolute inset-0"
            tone="danger"
            title="Could not open this editor"
            description={failure().message}
            actions={
              failure().retry ? (
                <Button label="Try again" size="sm" onClick={() => failure().retry?.()} />
              ) : undefined
            }
          />
        )}
      </Show>
    </>
  )
}
