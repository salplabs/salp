import { For, Loading, Show } from 'solid-js'
import { Dynamic, Portal } from '@solidjs/web'
import { Empty, LoadingState, ViewShown } from '@salplabs/ui'
import type { EditorGroup } from '../runtime/editor/group'
import type { NativePane } from './nativePane'
import { NativeEditorBoundary } from './NativeEditorBoundary'
import { PaneStatus } from './PaneStatus'
import { PARKED_VIEW } from '../parkedView'

type Group = Pick<EditorGroup, 'pane' | 'studios' | 'renderer'>

/**
 * Shows a feature's own editor, in the same frame as its tab and toolbar. The pane keeps its session
 * whichever renderer shows it. A studio can stay parked while another tab shows.
 */
export function NativeFeatureEditor(props: { group: Group; target: HTMLElement | undefined }) {
  return (
    <Show when={props.target}>
      {target => (
        <>
          <FeaturePane group={props.group} pane={props.group.pane()} target={target()} />
          <For each={props.group.studios()}>
            {studio => (
              <ViewShown value={studio.isShown}>
                <FeaturePane
                  group={props.group}
                  pane={studio.pane()}
                  target={target()}
                  parked={!studio.isShown()}
                />
                <PaneStatus pane={studio.isShown() ? studio.pane() : null} />
              </ViewShown>
            )}
          </For>
        </>
      )}
    </Show>
  )
}

function FeaturePane(props: {
  group: Group
  pane: NativePane | null
  target: HTMLElement
  parked?: boolean
}) {
  const pane = () => (props.pane?.type === 'feature' ? props.pane : null)
  const renderer = () => {
    const current = pane()
    return current ? props.group.renderer(current.renderer) : undefined
  }
  return (
    <Show when={pane()?.connectionId} keyed>
      {_connection => (
        <Portal mount={props.target}>
          <div class={PARKED_VIEW} data-parked={props.parked ? '' : undefined}>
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
          </div>
        </Portal>
      )}
    </Show>
  )
}
