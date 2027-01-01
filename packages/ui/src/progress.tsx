import { omit } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Progress as UiProgress, ProgressIndicator, ProgressTrack } from '@ui-sdk/solid/progress'
import * as primitiveStyles from './primitives.styles'
import { classes } from './classes'
import type { Size, Tone } from './appearance'

export function Skeleton(props: JSX.HTMLAttributes<HTMLDivElement>) {
  const rest = omit(props, 'class', 'children')
  return (
    <div
      {...rest}
      class={classes(primitiveStyles.SKELETON, props.class)}
      data-slot="root"
      aria-hidden="true"
    />
  )
}

interface ProgressProps extends Omit<JSX.HTMLAttributes<HTMLDivElement>, 'children'> {
  /** Completed amount; omit for indeterminate work. */
  value?: number
  max?: number
  size?: Size
  tone?: Tone
  label?: string
}

/** A determinate fill that glides between updates, or an indeterminate sweep while the total is unknown. */
export function Progress(props: ProgressProps) {
  const rest = omit(
    props,
    'value',
    'max',
    'size',
    'tone',
    'label',
    'class',
    'role',
    'aria-label',
    'style'
  )
  const max = () => (props.max !== undefined && props.max > 0 ? props.max : 100)
  const value = () =>
    props.value === undefined || !Number.isFinite(props.value)
      ? null
      : Math.min(max(), Math.max(0, props.value))
  return (
    <UiProgress
      {...rest}
      style={props.style || undefined}
      value={value()}
      min={0}
      max={max()}
      aria-label={props.label ?? props['aria-label']}
      class={classes(
        primitiveStyles.PROGRESS,
        primitiveStyles.TONE[props.tone ?? 'primary'],
        props.class
      )}
      data-size={props.size ?? 'sm'}
      data-tone={props.tone ?? 'primary'}
    >
      <ProgressTrack class={primitiveStyles.PROGRESS_TRACK}>
        <ProgressIndicator class={primitiveStyles.PROGRESS_INDICATOR} />
      </ProgressTrack>
    </UiProgress>
  )
}
