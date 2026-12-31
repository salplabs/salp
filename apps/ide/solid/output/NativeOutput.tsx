import { createMemo, For, lazy, Loading, Show } from 'solid-js'
import { ViewShown } from '@salplabs/ui'
import type { Output } from '../runtime/output'
import { OutputContext, type OutputPanel } from './OutputContext'

const BuildOutput = lazy(() => import('./BuildOutput').then(m => ({ default: m.BuildOutput })))
const ProblemsOutput = lazy(() =>
  import('./ProblemsOutput').then(m => ({ default: m.ProblemsOutput }))
)
const LanguageOutput = lazy(() =>
  import('./LanguageOutput').then(m => ({ default: m.LanguageOutput }))
)
const TerminalOutput = lazy(() =>
  import('./TerminalOutput').then(m => ({ default: m.TerminalOutput }))
)
const DebuggerOutput = lazy(() =>
  import('./DebuggerOutput').then(m => ({ default: m.DebuggerOutput }))
)
const PerformanceOutput = lazy(() =>
  import('./PerformanceOutput').then(m => ({ default: m.PerformanceOutput }))
)
const ServerOutput = lazy(() => import('./ServerOutput').then(m => ({ default: m.ServerOutput })))

const tabs = [
  { id: 'compiler', View: BuildOutput },
  { id: 'problems', View: ProblemsOutput },
  { id: 'language', View: LanguageOutput },
  { id: 'terminal', View: TerminalOutput },
  { id: 'debugger', View: DebuggerOutput },
  { id: 'performance', View: PerformanceOutput },
  { id: 'server', View: ServerOutput }
]

export const preloadNativeOutputs = () =>
  Promise.all(tabs.map(tab => tab.id !== 'performance' && tab.View.preload())).then(() => undefined)

/** A tab mounts when it is first shown and keeps its state from then on, until the project changes. */
export function NativeOutput(props: {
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
            <For each={tabs}>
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
