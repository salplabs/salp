import { children, omit, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Tree, TreeRow, type TreeProps, type TreeRowProps } from './tree'
import { classes } from './classes'

/** Row parts shared by PanelList and command palette results so both lists read as one surface. */
export const panelListStyles = {
  iconTile:
    'salp-command-icon-tile grid size-6 shrink-0 place-items-center text-[var(--salp-text-muted)] [&>.salp-icon]:size-4',
  text: 'salp-command-item-content block min-w-0 flex-1',
  label:
    'salp-command-item-label block truncate text-ui font-medium text-[var(--salp-text-highlighted)]',
  description: 'salp-command-item-description block truncate text-2xs text-[var(--salp-text-muted)]'
} as const

/** Rows fit command palette results: 48px, icon tile, label over one muted line. */
export const PANEL_LIST_ROW_HEIGHT = 48

/** Shared bounded surface for virtualized lists in panels and command palettes. */
export function PanelListFrame(props: {
  children?: JSX.Element
  maxHeight?: string
  class?: JSX.ClassValue
}) {
  return (
    <div
      class={classes('salp-panel-list flex min-h-0 min-w-0 flex-col', props.class)}
      style={{ 'max-height': props.maxHeight }}
    >
      {props.children}
    </div>
  )
}

/** At most five and a half rows plus the tree's edge padding: the cut-off row signals that the list scrolls. */
const PANEL_LIST_MAX = PANEL_LIST_ROW_HEIGHT * 5.5 + 8
const PANEL_LIST_MAX_HEIGHT = `min(${PANEL_LIST_MAX}px, 40dvh)`

/** Keyboard-navigable virtual rows that shrink to their content up to a bounded height. */
export function PanelList<T>(
  props: Omit<TreeProps<T>, 'rowHeight'> & { rowHeight?: number; maxHeight?: string }
) {
  const rest = omit(props, 'maxHeight', 'rowHeight')
  return (
    <PanelListFrame maxHeight={props.maxHeight ?? PANEL_LIST_MAX_HEIGHT}>
      <Tree
        {...rest}
        rowHeight={props.rowHeight ?? PANEL_LIST_ROW_HEIGHT}
        overscan={props.overscan ?? 2}
        expectedHeight={props.maxHeight ? undefined : PANEL_LIST_MAX}
      />
    </PanelListFrame>
  )
}

export type PanelListRowProps = Omit<
  TreeRowProps,
  'leading' | 'children' | 'variant' | 'description' | 'icon' | 'title'
> & {
  /** Rendered inside the icon tile. */
  icon?: JSX.Element
  /** Replaces the plain label, for example with search highlights. */
  title?: JSX.Element
  titleExtra?: JSX.Element
  description?: JSX.Element
}

/** One PanelList row; Tree owns treeitem semantics, the row only draws state. */
export function PanelListRow(props: PanelListRowProps) {
  const rest = omit(props, 'icon', 'title', 'titleExtra', 'description')
  // Slot getters allocate components; resolve each once for both the presence check and insertion.
  const icon = children(() => props.icon)
  const description = children(() => props.description)
  return (
    <TreeRow
      {...rest}
      flat
      variant="panel"
      leading={
        <Show when={icon()}>
          <span class={panelListStyles.iconTile} aria-hidden="true">
            {icon()}
          </span>
        </Show>
      }
    >
      <span class={panelListStyles.text}>
        <span class="flex min-w-0 items-center gap-2">
          <span
            class={classes(
              panelListStyles.label,
              'group-data-[selected]/tree-row:font-semibold group-data-[selected]/tree-row:text-[var(--salp-state-text)] [&>mark]:rounded-sm [&>mark]:bg-[color-mix(in_srgb,var(--salp-accent)_16%,transparent)] [&>mark]:text-inherit'
            )}
          >
            {props.title ?? props.label}
          </span>
          {props.titleExtra}
        </span>
        <Show when={description()}>
          <span class={panelListStyles.description}>{description()}</span>
        </Show>
      </span>
    </TreeRow>
  )
}
