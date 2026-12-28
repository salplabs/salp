import { createUniqueId, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Tooltip } from '../overlays/tooltip'
import { Icon } from '../primitives'
import { classes } from '../classes'

export type PanelIdentityProps = {
  icon: string
  title: JSX.Element
  /** A second line, such as the kind of thing and its file or id. */
  subtitle?: JSX.Element
  /** Shown in full on hover, for titles and subtitles that truncate. */
  hint?: string
  /** Code-like titles such as identifiers. */
  mono?: boolean
  /** A small marker after the title, such as an unsaved dot. */
  status?: JSX.Element
}

/** What a panel is on: an icon tile, a title and a muted second line. */
export function PanelIdentity(props: PanelIdentityProps) {
  const titleId = createUniqueId()
  const identity = (attributes?: JSX.HTMLAttributes<HTMLSpanElement>) => (
    <span
      {...attributes}
      role={props.hint ? 'group' : undefined}
      aria-labelledby={props.hint ? titleId : undefined}
      tabindex={props.hint ? 0 : undefined}
      class="flex min-w-0 flex-1 items-center gap-2"
    >
      <span class="flex size-7 shrink-0 items-center justify-center rounded-md bg-[var(--salp-accent)]/12 text-[var(--salp-accent)]">
        <Icon name={props.icon} size="sm" />
      </span>
      <span class="flex min-w-0 flex-1 flex-col leading-tight">
        <span class="flex min-w-0 items-center gap-1.5">
          <span
            id={titleId}
            class={classes(
              'truncate text-xs font-semibold text-[var(--salp-text-highlighted)]',
              props.mono && 'font-mono'
            )}
          >
            {props.title}
          </span>
          {props.status}
        </span>
        <Show when={props.subtitle}>
          <span class="truncate text-3xs text-[var(--salp-text-muted)]">{props.subtitle}</span>
        </Show>
      </span>
    </span>
  )
  return (
    <Show when={props.hint} fallback={identity()}>
      <Tooltip
        type="description"
        content={props.hint}
        trigger={attributes => identity(attributes as JSX.HTMLAttributes<HTMLSpanElement>)}
      />
    </Show>
  )
}
