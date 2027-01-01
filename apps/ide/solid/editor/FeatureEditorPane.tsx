import { For, Loading, Show } from 'solid-js'
import { Dynamic, Portal } from '@solidjs/web'
import { LoadingState, ViewShown } from '@salplabs/ui'
import type { EditorGroup } from '../runtime/editor/group'
import type { EditorPane } from '~/workbench/editor/editorPane'
import { EditorBoundary } from './EditorBoundary'
import { PaneStatus } from './PaneStatus'
import { PARKED_VIEW } from '../parkedView'

type Group = Pick<EditorGroup, 'pane' | 'studios'>

/**
 * Shows a feature's own editor, in the same frame as its tab and toolbar. A studio can stay parked while another tab shows.
 */
export function FeatureEditorPane(props: { group: Group; target: HTMLElement | undefined }) {
  return (
    <Show when={props.target}>
      {target => (
        <>
          <PaneView pane={props.group.pane()} target={target()} />
          <For each={props.group.studios()}>
            {studio => (
              <ViewShown value={studio.isShown}>
                <PaneView
                  pane={studio.pane()}
                  target={target()}
                  parked={!studio.isShown()}
                  setView={studio.setView}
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

function PaneView(props: {
  pane: EditorPane | null
  target: HTMLElement
  parked?: boolean
  setView?(view: HTMLElement): void
}) {
  const pane = () => (props.pane?.type === 'feature' ? props.pane : null)
  return (
    <Show when={pane()?.connectionId} keyed>
      {_connection => (
        <Portal mount={props.target}>
          <div
            ref={view => props.setView?.(view)}
            class={PARKED_VIEW}
            data-parked={props.parked ? '' : undefined}
          >
            <EditorBoundary>
              <Loading
                fallback={
                  <LoadingState class="absolute inset-0" variant="fill" label="Loading editor…" />
                }
              >
                <Dynamic component={pane()!.component} model={pane()!.model} />
              </Loading>
            </EditorBoundary>
          </div>
        </Portal>
      )}
    </Show>
  )
}
