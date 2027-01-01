import { children, createMemo, omit, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import * as primitiveStyles from './primitives.styles'
import { classes } from './classes'
import type { Size, Tone } from './appearance'
import { Icon } from './icon'

export type BadgeVariant = 'solid' | 'soft' | 'outline' | 'subtle'
type BadgeShape = 'rounded' | 'pill' | 'dot'
interface BadgeProps extends JSX.HTMLAttributes<HTMLSpanElement> {
  shape?: BadgeShape
  /** Truncate numeric labels visually, retaining the full accessible count. */
  max?: number
  tone?: Tone
  variant?: BadgeVariant
  size?: Size
  label?: string | number
  icon?: string
  leadingIcon?: string
}

export function Badge(props: BadgeProps) {
  const rest = omit(
    props,
    'tone',
    'variant',
    'size',
    'label',
    'icon',
    'leadingIcon',
    'shape',
    'max',
    'class',
    'children',
    'role',
    'aria-label',
    'aria-hidden'
  )
  const content = children(() =>
    props.shape === 'dot' ? undefined : (props.label ?? props.children)
  )
  const overflow = createMemo(
    () =>
      typeof props.label === 'number' &&
      Number.isFinite(props.label) &&
      Number.isFinite(props.max) &&
      props.label > Math.max(0, Math.floor(props.max!))
  )
  const text = () => (overflow() ? `${Math.max(0, Math.floor(props.max!))}+` : content())
  const dot = () => props.shape === 'dot'
  const name = () =>
    props['aria-label'] ??
    (dot() || overflow() ? (props.label == null ? undefined : String(props.label)) : undefined)
  const graphic = () => dot() || overflow() || !!(props['aria-label'] && content() == null)
  return (
    <span
      {...rest}
      class={classes(
        primitiveStyles.BADGE,
        primitiveStyles.TONE[props.tone ?? 'default'],
        dot()
          ? primitiveStyles.BADGE_DOT[props.size ?? 'sm']
          : [
              primitiveStyles.BADGE_FRAME,
              primitiveStyles.BADGE_SIZE[props.size ?? 'sm'],
              primitiveStyles.BADGE_VARIANT[props.variant ?? 'soft'],
              props.shape === 'pill' && primitiveStyles.BADGE_PILL
            ],
        props.class
      )}
      data-slot="base"
      role={props.role ?? (graphic() && name() ? 'img' : undefined)}
      aria-label={name()}
      aria-hidden={props['aria-hidden'] ?? (dot() && !name() ? 'true' : undefined)}
      data-tone={props.tone ?? 'default'}
      data-variant={props.variant ?? 'soft'}
      data-shape={props.shape ?? 'rounded'}
      data-size={props.size ?? 'sm'}
    >
      <Show when={!dot()}>
        {(props.leadingIcon || props.icon) && (
          <Icon name={props.leadingIcon ?? props.icon!} class="salp-badge-leading" />
        )}
        <Show when={text() != null}>
          <span
            class="salp-badge-label"
            data-slot="label"
            aria-hidden={overflow() ? 'true' : undefined}
          >
            {text()}
          </span>
        </Show>
      </Show>
    </span>
  )
}

/** A tabular count that mutes itself at zero, e.g. inside filter chips. */
export function Count(props: { value: number; class?: JSX.ClassValue }) {
  return (
    <span
      class={classes(
        'tabular-nums',
        { 'text-[var(--salp-text-dimmed)]': !props.value },
        props.class
      )}
    >
      {props.value}
    </span>
  )
}
