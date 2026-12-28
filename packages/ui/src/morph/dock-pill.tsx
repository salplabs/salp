import { omit } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Icon } from '../primitives'
import { classes } from '../classes'

const PILL =
  'salp-morph-dock-pill inline-flex cursor-pointer select-none items-center whitespace-nowrap rounded-full border-0 bg-transparent outline-none focus-visible:shadow-[var(--salp-shadow-raised)] disabled:cursor-default disabled:opacity-50 in-data-[morph-folded=floating]:hover:bg-[var(--salp-state-hover)] in-data-[morph-folded=floating]:focus-visible:bg-[var(--salp-tab-focus)]'
const SIZE = {
  md: 'min-h-8 gap-2 px-3 py-1.5 text-xs text-[var(--salp-text-highlighted)]',
  sm: 'h-5 gap-1.5 px-3 text-2xs leading-4 text-[var(--salp-text-toned)]'
} as const
const ICON = {
  accent: 'text-[var(--salp-accent)]',
  danger: 'text-[var(--salp-error)]'
} as const

export type MorphDockPillProps = Omit<JSX.ButtonHTMLAttributes<HTMLButtonElement>, 'title'> & {
  icon: string
  /** `danger` marks a failure; the icon is the accent colour otherwise. */
  tone?: 'accent' | 'danger'
  /** Spins the icon; the pill stays clickable. */
  busy?: boolean
  /** `sm` fits inline chrome such as a status bar. */
  size?: 'md' | 'sm'
}

/**
 * The folded form of a `MorphDock`: one pill shape for every docked
 * activity (the agent, background tasks). Docked flush with a bar, the
 * dock's surface owns the hover; only a floating dock's pill hovers itself.
 */
export function MorphDockPill(props: MorphDockPillProps) {
  const rest = omit(props, 'icon', 'tone', 'busy', 'size', 'class', 'type', 'children')
  return (
    <button
      {...rest}
      type={props.type ?? 'button'}
      class={classes(PILL, SIZE[props.size ?? 'md'], props.class)}
      aria-busy={props.busy ? 'true' : props['aria-busy']}
    >
      <Icon
        name={props.icon}
        size={props.size === 'sm' ? 12 : 14}
        class={classes(
          'shrink-0',
          ICON[props.tone ?? 'accent'],
          props.busy && 'animate-spin motion-reduce:animate-none'
        )}
      />
      {props.children}
    </button>
  )
}
