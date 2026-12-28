import { children, omit, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Button, Icon, type ButtonProps } from './primitives'
import { callEvent } from './events'
import { tabStyles as t } from './tabs.styles'
import { classes } from './classes'

export type TabGroupHeaderProps = Omit<
  ButtonProps,
  'label' | 'children' | 'leading' | 'trailing' | 'icon' | 'color'
> & {
  label: string
  expanded: boolean
  onExpandedChange: (expanded: boolean) => void
  count?: number
  color?: string
  dirty?: boolean
  actions?: JSX.Element
}
/** Group identity and expansion remain separate from adjacent menu actions. */
export function TabGroupHeader(props: TabGroupHeaderProps) {
  const actions = children(() => props.actions)
  const rest = omit(
    props,
    'label',
    'expanded',
    'onExpandedChange',
    'count',
    'color',
    'dirty',
    'actions',
    'class',
    'onClick',
    'onKeyDown'
  )
  const unavailable = () =>
    props.disabled || props.loading || String(props['aria-disabled']) === 'true'
  const toggle = () => {
    if (!unavailable()) props.onExpandedChange(!props.expanded)
  }
  const name = () =>
    `${props.expanded ? 'Collapse' : 'Expand'} group ${props.label}${props.count === undefined ? '' : `, ${props.count} open file${props.count === 1 ? '' : 's'}`}`
  return (
    <div class={t.groupHeader} data-slot="group-header">
      <Button
        {...rest}
        class={classes(t.groupToggle, props.class)}
        variant={props.variant ?? 'ghost'}
        size={props.size ?? 'xs'}
        aria-label={props['aria-label'] ?? name()}
        aria-expanded={props.expanded ? 'true' : 'false'}
        data-tab-group-header=""
        onMouseDown={event => {
          event.stopPropagation()
          callEvent(props.onMouseDown, event)
        }}
        onClick={event => {
          event.stopPropagation()
          if (unavailable()) return
          callEvent(props.onClick, event)
          if (!event.defaultPrevented) toggle()
        }}
        onKeyDown={event => {
          event.stopPropagation()
          if (unavailable()) return
          callEvent(props.onKeyDown, event)
          if (
            !event.defaultPrevented &&
            ((event.key === 'ArrowLeft' && props.expanded) ||
              (event.key === 'ArrowRight' && !props.expanded))
          ) {
            event.preventDefault()
            toggle()
          }
        }}
        leading={
          <>
            <span
              class={t.groupColor}
              style={{ 'background-color': props.color ?? 'var(--salp-accent)' }}
              aria-hidden="true"
            />
            <Icon
              name="chevron-right"
              size={12}
              class={classes(
                'text-[var(--salp-text-dimmed)] transition-transform duration-[var(--salp-motion-fast)] motion-reduce:transition-none',
                { 'rotate-90': props.expanded }
              )}
            />
          </>
        }
        trailing={
          <>
            <Show when={props.dirty}>
              <span class={t.groupDirty} role="img" aria-label="Unsaved changes" />
            </Show>
            <Show when={props.count !== undefined}>
              <span class={t.groupCount} aria-hidden="true">
                {props.count}
              </span>
            </Show>
          </>
        }
      >
        {props.label}
      </Button>
      {actions() != null && (
        <div class="flex shrink-0 items-center gap-px" data-slot="group-actions">
          {actions()}
        </div>
      )}
    </div>
  )
}
