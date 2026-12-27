import { useEditorServices } from './useEditorServices'
import { createEffect, createSignal, lazy, Loading, Show, untrack } from 'solid-js'
import { Alert } from '@salpland/ui'
import type { EditorCodeState, EditorGroupServices } from './contracts'

const CodeChromePanels = lazy(() =>
  import('./CodeChromePanels').then(m => ({ default: m.CodeChromePanels }))
)

export const preloadCodeChromePanels = () => CodeChromePanels.preload().then(() => undefined)

/** CodeMirror owns source, history and panels;
 Solid only observes its presentation. */
export function CodeChrome(props: {
  services: Pick<EditorGroupServices, 'getCodeState' | 'subscribeCode'> | undefined
}) {
  const { value: services } = useEditorServices(() => props.services)
  const [state, setState] = createSignal<EditorCodeState>(
    { panels: null, error: null },
    { ownedWrite: true }
  )
  let host: HTMLDivElement | undefined
  createEffect(
    () => services(),
    service => {
      if (!service) return
      const sync = () => setState(untrack(() => service.getCodeState()))
      const unsubscribe = service.subscribeCode(sync)
      sync()
      return unsubscribe
    }
  )
  return (
    <div
      ref={element => {
        host = element
      }}
      class="pointer-events-none absolute inset-0 z-30"
    >
      <Show when={state().panels}>
        <Loading>
          <CodeChromePanels panels={() => state().panels} host={() => host} />
        </Loading>
      </Show>
      <Show when={state().error}>
        <Alert
          class="pointer-events-auto absolute inset-x-3 top-2 shadow-[var(--salp-floating-shadow)]"
          tone="danger"
          description={state().error}
        />
      </Show>
    </div>
  )
}
