import { omit, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Icon } from './icon'
import { Spinner } from './spinner'
import { classes } from './classes'

interface ActionCardProps extends Omit<
  JSX.ButtonHTMLAttributes<HTMLButtonElement>,
  'title' | 'children'
> {
  icon: string
  title: JSX.Element
  /** Wraps onto further lines; Button labels stay single-line. */
  description?: JSX.Element
  /** `row` has no frame, for a short list of actions. */
  variant?: 'card' | 'row'
  /** The page's main next step uses the accent: as the fill of a card, or for the icon of a row. */
  emphasis?: 'default' | 'primary'
  loading?: boolean
}

const BASE =
  'salp-action-card group/action-card flex min-w-0 cursor-pointer select-none gap-3 text-start transition-[background-color,box-shadow] duration-[var(--salp-motion-fast)] outline-none focus-visible:ring-2 focus-visible:ring-[var(--salp-accent)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--salp-surface)] disabled:cursor-not-allowed disabled:opacity-55 motion-reduce:transition-none'
const CARD = 'items-start rounded-xl border p-4'
const ROW = 'items-center rounded-lg px-3 py-2'
const LOOK = {
  card: {
    default: `${CARD} border-[var(--salp-border)] bg-transparent enabled:hover:bg-[var(--salp-state-hover)]`,
    primary: `${CARD} border-transparent bg-[var(--salp-accent)] text-[var(--salp-text-inverted)] shadow-[var(--salp-shadow-sm)] enabled:hover:bg-[color-mix(in_srgb,var(--salp-accent)_88%,var(--salp-surface))]`
  },
  row: {
    default: `${ROW} enabled:hover:bg-[var(--salp-state-hover)]`,
    primary: `${ROW} bg-[var(--salp-state-hover)] enabled:hover:bg-[var(--salp-state-focus)]`
  }
}
const ICON = {
  card: {
    default: 'size-8 bg-[var(--salp-surface-elevated)] text-[var(--salp-text-muted)]',
    primary: 'size-8 bg-[color-mix(in_srgb,var(--salp-text-inverted)_20%,transparent)]'
  },
  row: {
    default: 'size-5 text-[var(--salp-text-muted)]',
    primary: 'size-5 text-[var(--salp-accent)]'
  }
}

/** A command presented as a card: icon, title and a wrapping description in one native button. */
export function ActionCard(props: ActionCardProps) {
  const rest = omit(
    props,
    'icon',
    'title',
    'description',
    'variant',
    'emphasis',
    'loading',
    'class',
    'disabled',
    'type',
    'aria-busy'
  )
  const variant = () => props.variant ?? 'card'
  const emphasis = () => props.emphasis ?? 'default'
  const filled = () => variant() === 'card' && emphasis() === 'primary'
  return (
    <button
      {...rest}
      type={props.type ?? 'button'}
      disabled={props.disabled || props.loading}
      aria-busy={props.loading ? 'true' : props['aria-busy']}
      class={classes(BASE, LOOK[variant()][emphasis()], props.class)}
      data-slot="base"
      data-emphasis={emphasis()}
      data-loading={props.loading ? '' : undefined}
    >
      <span
        class={classes('grid shrink-0 place-items-center rounded-lg', ICON[variant()][emphasis()])}
        data-slot="icon"
      >
        <Show when={props.loading} fallback={<Icon name={props.icon} size={16} />}>
          <Spinner size="sm" />
        </Show>
      </span>
      <span class="min-w-0" data-slot="content">
        <span
          class={classes('block text-sm font-medium', {
            'text-[var(--salp-text-highlighted)]': !filled()
          })}
          data-slot="title"
        >
          {props.title}
        </span>
        <Show when={props.description}>
          <span
            class={classes(
              'mt-0.5 block text-xs leading-5',
              filled() ? 'opacity-85' : 'text-[var(--salp-text-muted)]'
            )}
            data-slot="description"
          >
            {props.description}
          </span>
        </Show>
      </span>
    </button>
  )
}
