import { createMemo, For, Show } from 'solid-js'
import { CHORD_SEPARATOR, Dialog, Icon, Kbd } from '@salpland/ui'
import type { WorkbenchShellSnapshot } from '../runtime/host'
import { groupHints } from './statusFormat'

/** Keyboard and mouse reference for the focused editor, grouped like the studio dialogs. */
export function ControlsDialog(props: {
  hints: WorkbenchShellSnapshot['status']['hints']
  open: boolean
  onOpenChange(open: boolean): void
}) {
  const groups = createMemo(() => groupHints(props.hints))
  return (
    <Dialog
      open={props.open}
      onOpenChange={props.onOpenChange}
      title="Keyboard and mouse"
      size={groups().length > 2 ? 'xl' : 'md'}
    >
      <div class={groups().length > 2 ? 'grid gap-x-8 gap-y-5 sm:grid-cols-2' : 'space-y-5'}>
        <For each={groups()} keyed={group => group.label}>
          {group => (
            <section>
              <h3 class="mb-2 text-xs font-medium text-(--salp-text-muted)">{group().label}</h3>
              <ul class="space-y-1 text-xs">
                <For each={group().hints} keyed={hint => hint.id}>
                  {hint => (
                    <li class="flex items-center justify-between gap-3">
                      <span class="inline-flex items-center gap-1.5">
                        <Show when={hint().icon}>
                          <Icon name={hint().icon!} />
                        </Show>
                        {hint().label}
                      </span>
                      <span class="flex shrink-0 gap-1">
                        <For each={hint().keys ?? []}>
                          {key => (
                            <Show when={key !== CHORD_SEPARATOR} fallback={key}>
                              <Kbd>{key}</Kbd>
                            </Show>
                          )}
                        </For>
                      </span>
                    </li>
                  )}
                </For>
              </ul>
            </section>
          )}
        </For>
      </div>
    </Dialog>
  )
}
