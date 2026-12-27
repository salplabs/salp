import { NativeEditorBoundary } from './NativeEditorBoundary'
import { createEffect, createMemo, createSignal, Loading, Show } from 'solid-js'
import { Dynamic, Portal } from '@solidjs/web'
import { Empty, LoadingState } from '@salpland/ui'
import type { NativeFeaturePane, NativePaneServices } from './nativePane'
import { useEditorServices } from './useEditorServices'
/** Presentation registration is independent of the retained canonical pane session. */
export function NativeFeatureEditor(props: {
  services: NativePaneServices | undefined
  target: HTMLElement | undefined
}) {
  const { value: services } = useEditorServices(() => props.services)
  const [pane, setPane] = createSignal<NativeFeaturePane | null>(null, { ownedWrite: true })
  const [version, setVersion] = createSignal(0, { ownedWrite: true })
  createEffect(services, service => {
    const changed = () => setVersion(value => value + 1)
    return service?.subscribeNativeRenderers?.(changed)
  })
  createEffect(services, service => {
    const sync = () => {
      const binding = service?.getNativePane()
      setPane(binding?.type === 'feature' ? binding : null)
    }
    sync()
    return service?.subscribeNativePane(sync)
  })
  const renderer = createMemo(() => {
    version()
    const service = services(),
      current = pane()
    return current ? service?.getNativeRenderer?.(current.renderer) : undefined
  })
  return (
    <Show when={props.target && pane()?.connectionId} keyed>
      {_connection => (
        <Portal mount={props.target}>
          <Show
            when={renderer()}
            fallback={
              <Empty title="Editor presentation unavailable" description={pane()?.renderer} />
            }
          >
            {component => (
              <NativeEditorBoundary>
                <Loading
                  fallback={
                    <LoadingState class="absolute inset-0" variant="fill" label="Loading editor…" />
                  }
                >
                  <Dynamic component={component()} model={pane()!.model} />
                </Loading>
              </NativeEditorBoundary>
            )}
          </Show>
        </Portal>
      )}
    </Show>
  )
}
