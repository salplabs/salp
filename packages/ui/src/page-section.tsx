import { createUniqueId, omit, Show } from 'solid-js'
import { Dynamic, type JSX } from '@solidjs/web'
import { classes } from './classes'

export interface PageSectionProps extends Omit<JSX.HTMLAttributes<HTMLElement>, 'title'> {
  title: JSX.Element
  count?: number | null
  /** Trailing controls on the title row, such as an add action. */
  actions?: JSX.Element
  headingLevel?: 2 | 3 | 4
  /** `sm` is a small muted title for sections inside popovers and dense panels. */
  size?: 'md' | 'sm'
}

const HeadingTag = Dynamic as (
  props: JSX.HTMLAttributes<HTMLHeadingElement> & { component: 'h2' | 'h3' | 'h4' }
) => JSX.Element

/** A page-level labelled section. Sidebars keep the compact SectionHeader. */
export function PageSection(props: PageSectionProps) {
  const id = createUniqueId()
  const rest = omit(
    props,
    'title',
    'count',
    'actions',
    'headingLevel',
    'size',
    'children',
    'class',
    'aria-labelledby'
  )
  const small = () => props.size === 'sm'
  return (
    <section
      {...rest}
      aria-labelledby={props['aria-labelledby'] ?? `${id}-title`}
      class={classes('salp-page-section min-w-0', props.class)}
    >
      <div
        class={classes(
          'flex min-w-0 items-center',
          small() ? 'min-h-6 gap-1.5 px-2' : 'mb-2 min-h-7 gap-2'
        )}
        data-slot="header"
      >
        <HeadingTag
          component={`h${props.headingLevel ?? 2}`}
          id={`${id}-title`}
          class={classes(
            'truncate font-medium',
            small()
              ? 'text-2xs text-[var(--salp-text-muted)]'
              : 'text-sm text-[var(--salp-text-highlighted)]'
          )}
          data-slot="title"
        >
          {props.title}
        </HeadingTag>
        <Show when={(props.count ?? 0) > 0}>
          <span
            class={classes(
              small() ? 'text-2xs' : 'text-xs',
              'text-[var(--salp-text-dimmed)] tabular-nums'
            )}
            data-slot="count"
          >
            {props.count}
          </span>
        </Show>
        <Show when={props.actions}>
          <div class="ms-auto flex shrink-0 items-center gap-1" data-slot="actions">
            {props.actions}
          </div>
        </Show>
      </div>
      {props.children}
    </section>
  )
}
