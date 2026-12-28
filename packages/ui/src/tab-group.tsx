import { children, omit, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { TabGroupHeader, type TabGroupHeaderProps } from './tab-group-header'
import { classes } from './classes'

type HeaderIdentity =
  | 'label'
  | 'expanded'
  | 'onExpandedChange'
  | 'color'
  | 'count'
  | 'dirty'
  | 'actions'
export type TabGroupProps = JSX.HTMLAttributes<HTMLDivElement> & {
  label: string
  expanded: boolean
  onExpandedChange: (expanded: boolean) => void
  color?: string
  count?: number
  dirty?: boolean
  headerActions?: JSX.Element
  headerProps?: Omit<TabGroupHeaderProps, HeaderIdentity>
  /** Representative FileTab; only mounted while the group is collapsed. */
  collapsed?: JSX.Element
}

function GroupContents(props: { children?: JSX.Element }) {
  const content = children(() => props.children)
  return <>{content()}</>
}

/** Controlled group chrome without owning tabs, documents or drag state. */
export function TabGroup(props: TabGroupProps) {
  const rest = omit(
    props,
    'label',
    'expanded',
    'onExpandedChange',
    'color',
    'count',
    'dirty',
    'headerActions',
    'headerProps',
    'collapsed',
    'children',
    'class'
  )
  return (
    <div
      {...rest}
      role={props.role ?? 'group'}
      aria-label={props['aria-label'] ?? props.label}
      data-tab-group-expanded={props.expanded}
      class={classes(
        'relative inline-flex h-full shrink-0 items-stretch gap-px rounded-t-lg',
        { 'bg-[color-mix(in_srgb,var(--salp-accent)_5%,transparent)]': props.expanded },
        props.class
      )}
    >
      <Show when={props.expanded} fallback={<GroupContents>{props.collapsed}</GroupContents>}>
        <TabGroupHeader
          {...props.headerProps}
          label={props.label}
          expanded={props.expanded}
          onExpandedChange={props.onExpandedChange}
          color={props.color}
          count={props.count}
          dirty={props.dirty}
          actions={props.headerActions}
        />
        <GroupContents>{props.children}</GroupContents>
      </Show>
    </div>
  )
}
