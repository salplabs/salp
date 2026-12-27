import { createEffect, createMemo, For, Show, untrack } from 'solid-js'
import { Alert, Surface } from '@salpland/ui'
import {
  dismissEditorMessage,
  setEditorPanelsInset
} from '../../app/workbench/codemirror/editorPanels'
import type { EditorCodeState } from './contracts'
import { CodeSearch } from './CodeSearch'
import { CodeDialogs } from './CodeDialogs'
import '../../app/workbench/codemirror/editorOverlays.css'

type EditorPanels = NonNullable<EditorCodeState['panels']>

/** Lazy-loaded CodeMirror overlay chrome (search, dialogs, panel inset); off the cold shell graph. */
export function CodeChromePanels(props: {
  panels: () => EditorPanels | null
  host: () => HTMLDivElement | undefined
}) {
  let overlay: HTMLDivElement | undefined
  createEffect(
    () => ({ panels: props.panels(), node: overlay }),
    ({ panels, node }) => {
      if (!panels) return
      const sync = () =>
        setEditorPanelsInset(panels.view, node ? node.offsetTop + node.offsetHeight : 0)
      const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(sync)
      if (node) observer?.observe(node)
      sync()
      return () => {
        observer?.disconnect()
        setEditorPanelsInset(panels.view, 0)
      }
    }
  )
  return (
    <>
      <div
        ref={element => {
          overlay = element
        }}
        class="pointer-events-auto absolute inset-x-1 top-1 ms-auto flex max-h-[calc(100%_-_0.5rem)] max-w-xl flex-col gap-2 overflow-y-auto p-1"
      >
        <Show when={props.panels()}>
          {panels => (
            <>
              <Show when={panels().search && panels().view} keyed>
                {view => {
                  // Controlled inputs can read their final value while the panel closes.
                  const search = () => props.panels()?.search
                  const initial = untrack(search)!
                  const model = createMemo<typeof initial>(
                    previous => search() ?? previous ?? initial
                  )
                  return (
                    <Surface variant="floating">
                      <CodeSearch view={view} model={model()} />
                    </Surface>
                  )
                }}
              </Show>
              <CodeDialogs panels={panels()} mode="stack" />
              <For each={panels().messages} keyed={message => message.id}>
                {message => (
                  <Alert
                    class="shadow-[var(--salp-floating-shadow)]"
                    tone={
                      message().severity === 'error'
                        ? 'danger'
                        : message().severity === 'warning'
                          ? 'warning'
                          : 'info'
                    }
                    description={<span class="whitespace-pre-wrap">{message().message}</span>}
                    closeLabel="Dismiss message"
                    onClose={() => dismissEditorMessage(panels().view, message().id)}
                  />
                )}
              </For>
            </>
          )}
        </Show>
      </div>
      <Show when={props.panels()}>
        {panels => <CodeDialogs panels={panels()} mode="anchored" host={props.host()} />}
      </Show>
    </>
  )
}
