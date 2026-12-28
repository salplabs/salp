import { omit } from 'solid-js'
import { Dynamic, type JSX } from '@solidjs/web'
import { classes } from './classes'

export interface SurfaceProps extends JSX.HTMLAttributes<HTMLElement> {
  as?: 'div' | 'section' | 'aside' | 'main'
  variant?: 'plain' | 'floating'
}

const NativeSurface = Dynamic as (
  props: JSX.HTMLAttributes<HTMLElement> & { component: NonNullable<SurfaceProps['as']> }
) => JSX.Element
const floating =
  'overflow-hidden rounded-[var(--salp-floating-radius)] border border-[var(--salp-floating-border)] bg-[var(--salp-floating-surface)] shadow-[var(--salp-floating-shadow)]'

/** One surface without layout wrappers; callers own its contents and semantics. */
export function Surface(props: SurfaceProps) {
  const rest = omit(props, 'as', 'variant', 'class', 'children')
  return (
    <NativeSurface
      {...rest}
      component={props.as ?? 'div'}
      data-variant={props.variant ?? 'plain'}
      class={classes(
        'salp-surface min-h-0 min-w-0',
        props.variant === 'floating' && floating,
        props.class
      )}
    >
      {props.children}
    </NativeSurface>
  )
}
