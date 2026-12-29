import { lazy, Loading, Show } from 'solid-js'
import { Alert } from '@salpland/ui'
import type { EditorCode } from '../runtime/editor/group'

const CodeChromePanels = lazy(() =>
  import('./CodeChromePanels').then(m => ({ default: m.CodeChromePanels }))
)

export const preloadCodeChromePanels = () => CodeChromePanels.preload().then(() => undefined)

/** The editor owns its panels, and Solid only shows them. */
export function CodeChrome(props: { code: Pick<EditorCode, 'panels' | 'error'> | null }) {
  let host: HTMLDivElement | undefined
  return (
    <div
      ref={element => {
        host = element
      }}
      class="pointer-events-none absolute inset-0 z-30"
    >
      <Show when={props.code?.panels}>
        <Loading>
          <CodeChromePanels panels={() => props.code?.panels ?? null} host={() => host} />
        </Loading>
      </Show>
      <Show when={props.code?.error}>
        <Alert
          class="pointer-events-auto absolute inset-x-3 top-2 shadow-[var(--salp-floating-shadow)]"
          tone="danger"
          description={props.code?.error}
        />
      </Show>
    </div>
  )
}
