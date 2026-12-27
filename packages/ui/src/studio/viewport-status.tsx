import { Show } from 'solid-js'
import { Icon } from '../primitives'

export type ViewportStatusProps = {
  /** Element under the pointer, for example `head › cube 2`. */
  hover?: string | null
  selection?: string | null
  /** Compact scene statistics shown at the bottom right. */
  stats?: string | null
  class?: string
}

/** Bottom viewport readouts: hovered and selected elements on the left, scene statistics on the right. */
export function ViewportStatus(props: ViewportStatusProps) {
  return (
    <div
      data-slot="viewport-status"
      class={`pointer-events-none absolute inset-x-2 bottom-2 z-20 flex items-end justify-between gap-2 text-2xs leading-4 ${props.class ?? ''}`}
    >
      {/* One row, so it stays below the hotbar or transport; the selection leads because the hover
          text changes length with every move, and gives up its width first. */}
      <div class="flex min-w-0 items-end gap-1">
        <Show when={props.selection}>
          {selection => (
            <span
              role="status"
              class="min-w-0 max-w-48 truncate rounded bg-[var(--salp-accent)]/15 px-1.5 py-0.5 font-medium text-[var(--salp-accent)] shadow-sm backdrop-blur-sm"
            >
              {selection()}
            </span>
          )}
        </Show>
        <Show when={props.hover}>
          {hover => (
            <span class="flex min-w-0 shrink-[999] items-center gap-1 truncate rounded bg-[var(--salp-surface)]/85 px-1.5 py-0.5 text-[var(--salp-text)] shadow-sm backdrop-blur-sm">
              <Icon
                name="mouse-pointer-2"
                size="xs"
                class="shrink-0 text-[var(--salp-text-muted)]"
              />
              <span class="truncate">{hover()}</span>
            </span>
          )}
        </Show>
      </div>
      <Show when={props.stats}>
        {stats => (
          <span class="shrink-0 rounded bg-[var(--salp-surface)]/70 px-1.5 py-0.5 font-mono text-3xs text-[var(--salp-text-muted)] backdrop-blur-sm">
            {stats()}
          </span>
        )}
      </Show>
    </div>
  )
}
