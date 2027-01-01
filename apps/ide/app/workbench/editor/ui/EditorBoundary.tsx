import { Errored, Loading } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Button, Empty, LoadingState } from '@salplabs/ui'
/** A failed resource presentation must leave the workspace and other editors usable. */
export function EditorBoundary(props: { children: JSX.Element }) {
  return (
    <Errored
      fallback={(cause, reset) => (
        <Empty
          tone="danger"
          icon="circle-alert"
          title="Could not open this editor"
          description={cause() instanceof Error ? (cause() as Error).message : String(cause())}
          actions={
            <Button variant="soft" onClick={reset}>
              Retry editor
            </Button>
          }
        />
      )}
    >
      <Loading
        fallback={<LoadingState class="absolute inset-0" variant="fill" label="Loading editor…" />}
      >
        {props.children}
      </Loading>
    </Errored>
  )
}
