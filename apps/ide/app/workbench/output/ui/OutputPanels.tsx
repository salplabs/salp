import { createMemo, For, lazy, Loading, Show } from 'solid-js'
import { ViewShown } from '@salplabs/ui'
import type { Output } from '../output'
import { OutputContext, type OutputPanel } from './OutputContext'

import { outputTabs } from '~/session/workbench/outputTabs'

export const outputViews = outputTabs.map(({ id, load }) => ({ id, View: lazy(load) }))

/** A tab mounts when it is first shown and keeps its state from then on, until the project changes. */
export function OutputPanels(props: {
  output: Output | null
  activeTab: string | null
  visible: boolean
  actionsTarget?: HTMLElement
}) {
  const panel = createMemo((): OutputPanel | null => {
    if (!props.output) return null
    props.output.project()
    return {
      ...props.output,
      active: id => props.visible && props.activeTab === id,
      toolbar: () => props.actionsTarget
    }
  })
  return (
    <Show when={panel()} keyed>
      {panel => (
        <OutputContext value={panel}>
          <div class="h-full min-h-0" aria-label="Output panel content">
            <For each={outputViews}>
              {({ id, View }) => {
                const shown = createMemo<boolean>(before => before || panel.active(id))
                return (
                  <div
                    class="flex h-full min-h-0 flex-col [&[hidden]]:hidden"
                    hidden={props.activeTab !== id}
                  >
                    <Show when={shown()}>
                      <ViewShown value={() => panel.active(id)}>
                        <Loading>
                          <View />
                        </Loading>
                      </ViewShown>
                    </Show>
                  </div>
                )
              }}
            </For>
          </div>
        </OutputContext>
      )}
    </Show>
  )
}
