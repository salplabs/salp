import { createEffect, Errored, lazy, Loading, onSettled, Show } from 'solid-js'
import { Alert, Button } from '@salplabs/ui'
import type { EditorCode } from '~/workbench/editor/paneInput'

const CodeChromePanels = lazy(() =>
  import('./CodeChromePanels').then(m => ({ default: m.CodeChromePanels }))
)

/** By then, the project and its first editor are there. */
const PRELOAD_MS = 2000

export const preloadCodeChromePanels = () => CodeChromePanels.preload().then(() => undefined)

type Panels = NonNullable<EditorCode['panels']>

/** Takes the keys from the text while the field that they are for still loads. */
function LoadingPanel(props: { panels: Panels }) {
  let element: HTMLDivElement | undefined
  onSettled(() => {
    const { search, dialog, panels } = props.panels
    if ((search || dialog) && panels.view.hasFocus) element?.focus({ preventScroll: true })
  })
  return (
    <div
      ref={value => {
        element = value
      }}
      tabindex={-1}
      class="outline-none"
      onKeyDown={event => {
        if (event.key !== 'Escape') return
        event.preventDefault()
        const { panels } = props.panels
        if (!panels.closeDialog()) panels.closeSearch()
      }}
    />
  )
}

/** Without its panel, a search or dialog would keep the keys of the text. */
function FailedPanel(props: { panels: Panels; retry(): void }) {
  createEffect(
    () => props.panels,
    ({ search, dialog, panels }) => {
      if (dialog) panels.closeDialog()
      if (search) panels.closeSearch()
    }
  )
  return (
    <Alert
      class="pointer-events-auto absolute inset-x-3 top-2 shadow-[var(--salp-floating-shadow)]"
      tone="danger"
      description="Could not load the panels of the editor."
      actions={<Button label="Try again" size="sm" onClick={() => props.retry()} />}
    />
  )
}

/** The editor owns its panels, and Solid only shows them. */
export function CodeChrome(props: { code: Pick<EditorCode, 'panels' | 'error'> | null }) {
  let host: HTMLDivElement | undefined
  // The first search finds its panel ready, and the start does not have to wait for it.
  onSettled(() => {
    const timer = setTimeout(() => {
      preloadCodeChromePanels().catch(() => {})
    }, PRELOAD_MS)
    return () => clearTimeout(timer)
  })
  return (
    <div
      ref={element => {
        host = element
      }}
      class="pointer-events-none absolute inset-0 z-30"
    >
      <Show when={props.code?.panels}>
        {panels => (
          <Errored fallback={(_, retry) => <FailedPanel panels={panels()} retry={retry} />}>
            <Loading fallback={<LoadingPanel panels={panels()} />}>
              <CodeChromePanels panels={() => props.code?.panels ?? null} host={() => host} />
            </Loading>
          </Errored>
        )}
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
