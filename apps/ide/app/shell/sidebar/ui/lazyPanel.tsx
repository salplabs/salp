import { createComponent, createSignal, Show, type Component } from 'solid-js'
import { Button, Empty } from '@salplabs/ui'
import type { LatePart } from '~/shared/latePart'

function FailedPanel(props: { message: string; retry(): void }) {
  return (
    <Empty
      tone="danger"
      title="Could not load this panel"
      description={props.message}
      actions={<Button label="Try again" size="sm" onClick={() => props.retry()} />}
    />
  )
}

/** Stands in for a panel whose model is not there. */
export function MissingModel(props: { part: LatePart<object> }) {
  return (
    <Show when={props.part.error()}>
      {message => <FailedPanel message={message()} retry={props.part.show} />}
    </Show>
  )
}

/** Loads a panel on first render; a failed chunk shows a retry instead of a blank pane. */
export function lazyPanel<P extends object>(load: () => Promise<Component<P>>) {
  let loaded: Component<P> | undefined
  let inflight: Promise<Component<P>> | undefined
  const preload = () =>
    (inflight ??= load().then(
      component => {
        loaded = component
        return component
      },
      cause => {
        // Let the next render or preload retry the import.
        inflight = undefined
        throw cause
      }
    ))
  function Lazy(props: P) {
    if (loaded) return createComponent(loaded, props)
    const [box, setBox] = createSignal<{ component?: Component<P>; error?: unknown }>(
      {},
      { ownedWrite: true }
    )
    const start = () =>
      void preload().then(
        component => setBox({ component }),
        error => setBox({ error })
      )
    start()
    return (
      <Show
        when={box().component}
        keyed
        fallback={
          <Show when={'error' in box()}>
            <FailedPanel
              message={errorMessage(box().error)}
              retry={() => {
                setBox({})
                start()
              }}
            />
          </Show>
        }
      >
        {Comp => createComponent(Comp, props)}
      </Show>
    )
  }
  Lazy.preload = preload
  return Lazy
}

const errorMessage = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))
