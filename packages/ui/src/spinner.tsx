import type { JSX } from '@solidjs/web'
import * as primitiveStyles from './primitives.styles'
import { classes } from './classes'
import { applyRest, ownProps } from './rest'
import type { Size } from './appearance'

interface SpinnerProps extends JSX.HTMLAttributes<HTMLSpanElement> {
  size?: Size
  label?: string
}

const SPINNER_PROPS = ownProps(
  'size',
  'label',
  'class',
  'children',
  'role',
  'aria-label',
  'aria-hidden'
)
export function Spinner(props: SpinnerProps) {
  const label = () => props.label ?? props['aria-label']
  const element = (
    <span
      class={classes(primitiveStyles.SPINNER, props.class)}
      data-slot="spinner"
      data-size={props.size ?? 'sm'}
      role={props.role ?? (label() ? 'status' : undefined)}
      aria-label={label()}
      aria-hidden={props['aria-hidden'] ?? (label() ? undefined : 'true')}
    >
      <svg viewBox="0 0 24 24" width="1em" height="1em" fill="none" aria-hidden="true">
        <circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="2" opacity="0.2" />
        <path
          d="M12 3a9 9 0 0 1 9 9"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
        />
      </svg>
    </span>
  )
  applyRest(element as HTMLSpanElement, props, SPINNER_PROPS)
  return element
}
