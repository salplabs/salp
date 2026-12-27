import { Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Icon } from '../primitives'

export type PanelHeadingProps = {
  title: JSX.Element
  icon?: string
  /** Small label above the title, for example the kind of item inspected. */
  eyebrow?: JSX.Element
  description?: JSX.Element
  /** Buttons aligned with the title. */
  actions?: JSX.Element
  /** Content below the description, for example a scope switch. */
  children?: JSX.Element
  class?: string
}

/** Header for an inspector or side panel: what is shown, why, and the actions that apply to it. */
export function PanelHeading(props: PanelHeadingProps) {
  return (
    <header
      data-slot="panel-heading"
      class={`shrink-0 space-y-2 border-b border-[var(--salp-divider-color)] px-3 pb-2.5 pt-3 ${props.class ?? ''}`}
    >
      <div class="flex items-start gap-2">
        <Show when={props.icon}>
          <span class="mt-px flex size-6 shrink-0 items-center justify-center rounded-md bg-[var(--salp-accent)]/12 text-[var(--salp-accent)]">
            <Icon name={props.icon!} size="sm" />
          </span>
        </Show>
        <div class="min-w-0 flex-1">
          <Show when={props.eyebrow}>
            <p class="truncate text-2xs font-semibold text-[var(--salp-text-muted)]">
              {props.eyebrow}
            </p>
          </Show>
          <h2 class="truncate text-sm font-semibold text-[var(--salp-text-highlighted)]">
            {props.title}
          </h2>
          <Show when={props.description}>
            <p class="mt-0.5 text-2xs leading-4 text-[var(--salp-text-muted)]">
              {props.description}
            </p>
          </Show>
        </div>
        <Show when={props.actions}>
          <div class="flex shrink-0 items-center gap-1">{props.actions}</div>
        </Show>
      </div>
      {props.children}
    </header>
  )
}
