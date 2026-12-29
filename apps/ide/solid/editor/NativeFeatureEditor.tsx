import { Loading, Show } from 'solid-js'
import { Dynamic, Portal } from '@solidjs/web'
import { Empty, LoadingState } from '@salpland/ui'
import type { EditorGroup } from '../runtime/editor/group'
import { afterFirstPaint } from '../utils/afterFirstPaint'
import { NativeEditorBoundary } from './NativeEditorBoundary'

/**
 * Shows a feature's own editor. The pane keeps its session whichever renderer shows it. Its tab
 * shows first, because a studio can take longer to build than a frame.
 */
export function NativeFeatureEditor(props: {
  group: Pick<EditorGroup, 'pane' | 'renderer'>
  target: HTMLElement | undefined
}) {
  const pane = () => {
    const pane = props.group.pane()
    return pane?.type === 'feature' ? pane : null
  }
  const renderer = () => {
    const current = pane()
    return current ? props.group.renderer(current.renderer) : undefined
  }
  return (
    <Show when={props.target && pane()?.connectionId} keyed>
      {_connection => {
        const painted = afterFirstPaint(() => true, true)
        return (
          <Show when={painted()}>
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
                        <LoadingState
                          class="absolute inset-0"
                          variant="fill"
                          label="Loading editor…"
                        />
                      }
                    >
                      <Dynamic component={component()} model={pane()!.model} />
                    </Loading>
                  </NativeEditorBoundary>
                )}
              </Show>
            </Portal>
          </Show>
        )
      }}
    </Show>
  )
}
