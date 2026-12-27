import { children, createUniqueId, omit } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Icon } from './primitives'

export type EmptyProps = Omit<JSX.HTMLAttributes<HTMLDivElement>, 'title'> & {
  title?: JSX.Element
  description?: JSX.Element
  icon?: string
  tone?: 'neutral' | 'warning' | 'danger'
  /** `panel` is the inline row inset for short output panels (Build, Problems) so it never clips. */
  variant?: 'default' | 'sidebar' | 'inline' | 'panel'
  compact?: boolean
  actions?: JSX.Element
}
const variants = {
  default:
    'salp-empty-state grid min-h-32 content-center justify-items-center gap-2 p-8 text-center text-ui',
  /** Narrow sidebars keep the icon in its own column; text wraps beside it and actions sit under the text. */
  sidebar:
    'salp-sidebar-empty mx-1 my-1.5 grid min-w-0 shrink-0 items-start gap-x-3 gap-y-2 px-3 py-2 text-start text-xs',
  inline: 'flex min-w-0 items-center gap-3 px-3 py-2 text-start text-xs',
  panel: 'mx-1 my-1.5 flex min-w-0 items-center gap-3 px-3 py-2 text-start text-xs'
} as const
/** Shared empty, unavailable and filtered states; the host supplies announcement semantics. */
export function Empty(props: EmptyProps) {
  const title = children(() => props.title)
  const description = children(() => props.description)
  const content = children(() => props.children)
  const actions = children(() => props.actions)
  const id = `salp-empty-${createUniqueId()}`
  const rest = omit(
    props,
    'title',
    'description',
    'icon',
    'tone',
    'variant',
    'compact',
    'actions',
    'children',
    'class',
    'aria-labelledby',
    'aria-describedby'
  )
  const variant = () => props.variant ?? 'default'
  const inlineRow = () => variant() !== 'default'
  return (
    <div
      {...rest}
      class={[
        'salp-empty text-[var(--salp-text-muted)]',
        variants[variant()],
        variant() === 'sidebar' &&
          (props.icon ? 'grid-cols-[auto_minmax(0,1fr)]' : 'grid-cols-[minmax(0,1fr)]'),
        props.class
      ]}
      data-variant={variant()}
      data-tone={props.tone ?? 'neutral'}
      data-compact={props.compact ? '' : undefined}
      aria-labelledby={
        props['aria-labelledby'] ?? (props.role && title() != null ? `${id}-title` : undefined)
      }
      aria-describedby={
        props['aria-describedby'] ??
        (props.role && description() != null ? `${id}-description` : undefined)
      }
    >
      {props.icon && (
        <span
          class={[
            'grid size-10 shrink-0 place-items-center rounded-xl bg-[var(--salp-surface-elevated)] text-[var(--salp-text-dimmed)]',
            {
              'size-8!': props.compact || inlineRow(),
              'bg-[color-mix(in_srgb,var(--salp-warning)_10%,transparent)]! text-[var(--salp-warning)]!':
                props.tone === 'warning',
              'bg-[color-mix(in_srgb,var(--salp-danger)_10%,transparent)]! text-[var(--salp-danger)]!':
                props.tone === 'danger'
            }
          ]}
          data-slot="icon"
          aria-hidden="true"
        >
          <Icon name={props.icon} size={props.compact || inlineRow() ? 16 : 20} />
        </span>
      )}
      <div
        class={[
          'min-w-0',
          {
            'flex-1': inlineRow() && variant() !== 'sidebar',
            'self-center': variant() === 'sidebar'
          }
        ]}
        data-slot="content"
      >
        {title() != null && (
          <p
            id={`${id}-title`}
            class="text-ui font-medium text-[var(--salp-text-highlighted)]"
            data-slot="title"
          >
            {title()}
          </p>
        )}
        {description() != null && (
          <p
            id={`${id}-description`}
            class={[
              'text-xs leading-relaxed',
              inlineRow() ? 'mt-0.5 max-w-prose' : 'mt-1 max-w-64'
            ]}
            data-slot="description"
          >
            {description()}
          </p>
        )}
        {content()}
      </div>
      {actions() != null && (
        <div
          class={[
            'flex gap-1.5',
            {
              'mt-1': !inlineRow(),
              'flex-wrap items-center': true,
              'justify-center': !inlineRow() && variant() !== 'sidebar',
              'col-start-2': variant() === 'sidebar' && !!props.icon
            }
          ]}
          data-slot="actions"
        >
          {actions()}
        </div>
      )}
    </div>
  )
}
/** Existing extension callers retain their original name and default presentation. */
export function EmptyState(props: EmptyProps) {
  return <Empty {...props} />
}
