import { children, omit, Show } from 'solid-js'
import { Dynamic, type JSX } from '@solidjs/web'
import { HOVER_ACTIONS_CLASS, HOVER_SCOPE_CLASS } from './hover-actions'
import { classes } from './classes'

interface ListGroupProps extends JSX.HTMLAttributes<HTMLDivElement> {}

/** Rows share one bordered container with hairline dividers instead of nested rounded cards. */
export function ListGroup(props: ListGroupProps) {
  const rest = omit(props, 'class', 'children')
  return (
    <div
      {...rest}
      class={classes(
        'salp-list-group min-w-0 divide-y divide-[var(--salp-divider-color)] overflow-hidden rounded-xl border border-[var(--salp-border)]',
        props.class
      )}
      data-slot="base"
    >
      {props.children}
    </div>
  )
}

type ListItemVariant = 'row' | 'plain'
interface ListItemProps extends Omit<JSX.HTMLAttributes<HTMLElement>, 'title'> {
  as?: 'article' | 'div'
  /** `row` sits inside a ListGroup, `plain` has no frame or dividers. */
  variant?: ListItemVariant
  /** `compact` is one 36px line with the meta inline, for popovers and dense panels. */
  density?: 'default' | 'compact'
  /** The item the reader is on: neutral selected fill and aria-current on the activation target. */
  current?: boolean
  /** Show actions only on hover or keyboard focus (always on touch screens). */
  revealActions?: boolean
  leading?: JSX.Element
  title: JSX.Element
  /** Inline after the title, for example a status badge. */
  titleExtra?: JSX.Element
  headingLevel?: 2 | 3 | 4
  /** One muted line; separate parts with ListItemSeparator. Hover targets inside opt in with `pointer-events-auto`. */
  meta?: JSX.Element
  footer?: JSX.Element
  /** Controls stay interactive above the whole-item activation target. */
  actions?: JSX.Element
  onActivate?: () => void
  /** Required with onActivate: the accessible name of the whole-item button. */
  activateLabel?: string
  activateDisabled?: boolean
}

const Native = Dynamic as (
  props: JSX.HTMLAttributes<HTMLElement> & { component: 'article' | 'div' }
) => JSX.Element
const HeadingTag = Dynamic as (
  props: JSX.HTMLAttributes<HTMLElement> & { component: 'h2' | 'h3' | 'h4' | 'div' }
) => JSX.Element
const VARIANT: Record<ListItemVariant, string> = {
  row: 'gap-3 px-4 py-3',
  plain: 'gap-3 rounded-lg px-3 py-2'
}

const COMPACT = 'h-9 gap-2 rounded-md px-2'

/** A media row with one optional full-item activation target; nested controls remain siblings, never descendants, of that button. */
export function ListItem(props: ListItemProps) {
  const rest = omit(
    props,
    'as',
    'variant',
    'density',
    'current',
    'revealActions',
    'leading',
    'title',
    'titleExtra',
    'headingLevel',
    'meta',
    'footer',
    'actions',
    'onActivate',
    'activateLabel',
    'activateDisabled',
    'class',
    'children'
  )
  // A slot getter can allocate components. Resolve it once for both presence
  // checks and insertion, retaining that owner as presentation branches change.
  const leading = children(() => props.leading)
  const meta = children(() => props.meta)
  const footer = children(() => props.footer)
  const actions = children(() => props.actions)
  const variant = () => props.variant ?? 'row'
  const compact = () => props.density === 'compact'
  return (
    <Native
      {...rest}
      component={props.as ?? 'div'}
      data-slot="base"
      data-variant={variant()}
      data-density={compact() ? 'compact' : undefined}
      data-current={props.current ? '' : undefined}
      data-activatable={props.onActivate ? '' : undefined}
      class={classes(
        'salp-list-item relative flex min-w-0 items-center transition-colors duration-[var(--salp-motion-fast)] motion-reduce:transition-none',
        HOVER_SCOPE_CLASS,
        compact() ? COMPACT : VARIANT[variant()],
        {
          'focus-within:bg-[var(--salp-state-hover)] hover:bg-[var(--salp-state-hover)] transition-[background-color,border-color,color,box-shadow,opacity] duration-[var(--salp-motion-fast)] ease-out motion-reduce:transition-none':
            !!props.onActivate,
          'bg-[var(--salp-state-selected)]! hover:bg-[var(--salp-state-selected-hover)]!':
            !!props.current
        },
        props.class
      )}
    >
      <Show when={props.onActivate}>
        <button
          type="button"
          class="absolute inset-0 cursor-pointer select-none rounded-[inherit] outline-none focus-visible:ring-2 focus-visible:ring-[var(--salp-accent)] focus-visible:ring-inset disabled:cursor-default"
          aria-label={props.activateLabel}
          aria-current={props.current ? 'true' : undefined}
          disabled={props.activateDisabled}
          onClick={() => props.onActivate?.()}
          data-slot="activate"
        />
      </Show>
      <Show when={leading()}>
        <div class="pointer-events-none shrink-0" data-slot="leading">
          {leading()}
        </div>
      </Show>
      <div class="pointer-events-none min-w-0 flex-1" data-slot="content">
        <div class={classes('flex min-w-0 gap-2', compact() ? 'items-baseline' : 'items-center')}>
          <HeadingTag
            component={props.headingLevel ? `h${props.headingLevel}` : 'div'}
            class={classes(
              'truncate font-medium text-[var(--salp-text-highlighted)]',
              compact() ? 'text-xs leading-5' : 'text-sm leading-5'
            )}
            data-slot="title"
          >
            {props.title}
          </HeadingTag>
          <Show when={compact() && meta()}>
            <span
              class="min-w-0 shrink truncate text-3xs text-[var(--salp-text-dimmed)] [&_button]:pointer-events-auto"
              data-slot="meta"
            >
              {meta()}
            </span>
          </Show>
          {props.titleExtra}
        </div>
        <Show when={!compact() && meta()}>
          <div
            class="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs leading-5 text-[var(--salp-text-muted)] [&_button]:pointer-events-auto"
            data-slot="meta"
          >
            {meta()}
          </div>
        </Show>
        <Show when={footer()}>
          <div
            class="mt-1.5 flex min-w-0 flex-wrap items-center gap-1.5 [&_button]:pointer-events-auto"
            data-slot="footer"
          >
            {footer()}
          </div>
        </Show>
        {props.children}
      </div>
      <Show when={actions()}>
        <div
          class={classes('relative z-10 flex shrink-0 items-center gap-0.5', {
            [HOVER_ACTIONS_CLASS]: !!props.revealActions
          })}
          data-slot="actions"
        >
          {actions()}
        </div>
      </Show>
    </Native>
  )
}

/** A decorative dot between ListItem meta parts. */
export function ListItemSeparator() {
  return (
    <span aria-hidden="true" class="shrink-0 opacity-50">
      ·
    </span>
  )
}
