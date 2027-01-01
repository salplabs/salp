import { children, createMemo, For, omit, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Skeleton } from './progress'
import { Spinner } from './spinner'
import { type Size } from './appearance'
import { classes } from './classes'

type LoadingStateProps = Omit<JSX.HTMLAttributes<HTMLDivElement>, 'children' | 'role'> & {
  label?: string
  description?: JSX.Element
  variant?: 'inline' | 'block' | 'fill'
  size?: Size
  /** Decorative placeholders, such as SkeletonRows; no interactive content. */
  children?: JSX.Element
}
/** One accessible status for inline tasks, contained sections, or a whole available area. */
export function LoadingState(props: LoadingStateProps) {
  const rest = omit(props, 'label', 'description', 'variant', 'size', 'children', 'class')
  const content = children(() => props.children)
  const description = children(() => props.description)
  const label = () => props.label ?? 'Loading…'
  return (
    <div
      {...rest}
      role="status"
      aria-live="polite"
      aria-label={label()}
      aria-busy="true"
      data-loading-state
      data-variant={props.variant ?? 'block'}
      class={classes(
        'salp-loading-state min-w-0 text-[var(--salp-text-muted)]',
        props.variant === 'inline'
          ? 'inline-flex items-center gap-2 text-xs'
          : 'flex flex-col items-center justify-center gap-3 px-4 py-6 text-center text-sm',
        props.variant === 'fill' && 'h-full min-h-0 flex-1',
        props.class
      )}
    >
      <div class="flex min-w-0 items-center justify-center gap-2">
        <Spinner size={props.size ?? 'sm'} aria-hidden="true" />
        <span>{label()}</span>
      </div>
      <Show when={description()}>
        <div class="max-w-md text-xs leading-5">{description()}</div>
      </Show>
      <Show when={content()}>
        <div aria-hidden="true" class="w-full min-w-0">
          {content()}
        </div>
      </Show>
    </div>
  )
}
type SkeletonRowsProps = Omit<JSX.HTMLAttributes<HTMLDivElement>, 'children'> & {
  rows?: number
  variant?: 'text' | 'form'
}
/** Repeated decorative text or label/control placeholders; pair with a LoadingState label. */
export function SkeletonRows(props: SkeletonRowsProps) {
  const rest = omit(props, 'rows', 'variant', 'class')
  const rows = createMemo(() =>
    Array.from(
      {
        length: Number.isFinite(props.rows ?? 3)
          ? Math.max(0, Math.min(40, Math.trunc(props.rows ?? 3)))
          : 3
      },
      (_, index) => index
    )
  )
  return (
    <div
      {...rest}
      aria-hidden="true"
      data-skeleton-rows
      data-variant={props.variant ?? 'text'}
      class={classes('flex min-w-0 flex-col gap-3', props.class)}
    >
      <For each={rows()}>
        {index => (
          <div
            data-skeleton-row
            class={
              props.variant === 'form'
                ? 'grid grid-cols-[minmax(5rem,2fr)_minmax(0,3fr)] items-center gap-4'
                : undefined
            }
          >
            <Skeleton class={classes('h-3', ['w-3/4', 'w-3/5', 'w-4/5'][index % 3])} />
            <Show when={props.variant === 'form'}>
              <Skeleton class="h-7 w-full" />
            </Show>
          </div>
        )}
      </For>
    </div>
  )
}
