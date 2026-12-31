import { createEffect, createMemo, For, Show, untrack } from 'solid-js'
import { Alert, Surface } from '@salplabs/ui'
import type { EditorCode } from '../runtime/editor/group'
import { CodeSearch } from './CodeSearch'
import { CodeDialogs } from './CodeDialogs'

type EditorPanels = NonNullable<EditorCode['panels']>

/** Lazy-loaded overlays of the code editor (search, dialogs, panel inset); off the cold shell graph. */
export function CodeChromePanels(props: {
  panels: () => EditorPanels | null
  host: () => HTMLDivElement | undefined
}) {
  let overlay: HTMLDivElement | undefined
  /** Stays the same while the editor does, although every change is a new snapshot. */
  const controller = createMemo(() => props.panels()?.panels)
  createEffect(
    () => ({ panels: controller(), node: overlay }),
    ({ panels, node }) => {
      if (!panels) return
      const sync = () => panels.setInset(node ? node.offsetTop + node.offsetHeight : 0)
      const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(sync)
      if (node && observer) observer.observe(node)
      else sync()
      return () => {
        observer?.disconnect()
        panels.setInset(0)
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
              <Show when={panels().search && panels().panels} keyed>
                {controller => {
                  // Controlled inputs can read their final value while the panel closes.
                  const search = () => props.panels()?.search
                  const initial = untrack(search)!
                  const model = createMemo<typeof initial>(
                    previous => search() ?? previous ?? initial
                  )
                  return (
                    <Surface variant="floating">
                      <CodeSearch panels={controller} model={model()} />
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
                    onClose={() => panels().panels.dismissMessage(message().id)}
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
