import { For, Show } from 'solid-js'
import { Button, Checkbox, classes } from '@salplabs/ui'
import {
  toggleHunkSelection,
  type selectablePatchHunks
} from '../../../app/workbench/editor/gitDiffSelection'

type Props = {
  hunks: ReturnType<typeof selectablePatchHunks>
  selected: ReadonlySet<number>
  busy: boolean
  staged: boolean
  onSelect(value: Set<number>): void
  onApply(): void
}
export function PatchSelection(props: Props) {
  return (
    <div class="flex min-h-0 flex-1 flex-col">
      <div class="flex items-center gap-3 border-b border-[var(--salp-divider-color)] p-2">
        <Button
          size="xs"
          disabled={!props.selected.size || props.busy}
          loading={props.busy}
          onClick={props.onApply}
        >
          {props.staged ? 'Unstage selected lines' : 'Stage selected lines'}
        </Button>
        <p class="text-xs text-[var(--salp-text-muted)]">
          Select a hunk or individual changed lines.
        </p>
      </div>
      <div class="min-h-0 flex-1 overflow-auto font-mono text-xs">
        <For each={props.hunks}>
          {hunk => (
            <section>
              <button
                type="button"
                class="w-full cursor-pointer bg-[var(--salp-surface-elevated)] px-2 py-1 text-left text-[var(--salp-text)]"
                disabled={props.busy}
                onClick={() => props.onSelect(toggleHunkSelection(new Set(props.selected), hunk))}
              >
                {`${hunk.header} · Select hunk`}
              </button>
              <For each={hunk.lines}>
                {line => (
                  <label
                    class={classes(
                      'flex gap-2 whitespace-pre px-2',
                      line.text.startsWith('+')
                        ? 'bg-[var(--salp-success)]/10'
                        : line.text.startsWith('-')
                          ? 'bg-[var(--salp-danger)]/10'
                          : ''
                    )}
                  >
                    <Show when={line.changed} fallback={<span class="w-3 shrink-0" />}>
                      <Checkbox
                        ariaLabel={`Select patch line ${line.number}`}
                        checked={props.selected.has(line.number)}
                        disabled={props.busy}
                        onCheckedChange={checked => {
                          const next = new Set(props.selected)
                          if (checked) next.add(line.number)
                          else next.delete(line.number)
                          props.onSelect(next)
                        }}
                        size="xs"
                      />
                    </Show>
                    <span>{line.text}</span>
                  </label>
                )}
              </For>
            </section>
          )}
        </For>
      </div>
    </div>
  )
}
