import { For, omit } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { createParts } from '@ui-sdk/solid/primitive'
import type { ListMove } from './list-move'
import { sortable } from './sortable'

const { Root, Item } = createParts(sortable, { root: 'div', item: 'div' })

type SortableListProps = Omit<
  JSX.HTMLAttributes<HTMLDivElement>,
  'role' | 'aria-label' | 'onChange' | 'children'
> & {
  ariaLabel: string
  /** Every item's key in the order they show. */
  value: readonly string[]
  /**
   * An item was dropped somewhere new: `moved.key` went from index `from` to `to` of `value`.
   * Return `false` when the move was not taken; it is then announced as put back.
   */
  onValueChange(value: string[], moved: ListMove): boolean | void
  selected: string | null
  onSelectedChange(key: string): void
  orientation?: 'horizontal' | 'vertical' | 'grid'
  /** Items stay selectable but can't be picked up. */
  locked?: boolean
  itemLabel?: (key: string) => string | undefined
  /** Renders one item, a `SortableItem` with that key, in the order it shows now. */
  children: (key: string) => JSX.Element
}

/**
 * ui-sdk's reorder over a single-select listbox: drag an item, or press Space on it, move it
 * with the arrows and press Space again. The grabbed item gets `data-grabbed` and follows the
 * pointer through `--drag-x` and `--drag-y`.
 */
export function SortableList(props: SortableListProps) {
  const rest = omit(
    props,
    'ariaLabel',
    'value',
    'onValueChange',
    'selected',
    'onSelectedChange',
    'orientation',
    'locked',
    'itemLabel',
    'children',
    'style'
  )
  return (
    <Root
      {...rest}
      style={props.style || undefined}
      aria-label={props.ariaLabel}
      value={[...props.value]}
      onItemMove={(value: string[], move: ListMove) => {
        if (props.onValueChange(value, move) === false) return false
        const root = document.activeElement?.closest('[data-slot="sortable"]')
        // Hosts that key items by position keep the old element at the old index.
        if (root)
          queueMicrotask(() =>
            root.querySelectorAll<HTMLElement>('[data-slot="sortable-item"]')[move.to]?.focus()
          )
      }}
      selected={props.selected}
      onSelectedChange={(key: string | null, details: { cancel(): void }) => {
        details.cancel()
        if (key !== null) props.onSelectedChange(key)
      }}
      orientation={props.orientation ?? 'vertical'}
      locked={props.locked ?? false}
      itemLabel={props.itemLabel}
    >
      {state => <For each={state.order}>{key => props.children(key)}</For>}
    </Root>
  )
}

type SortableItemProps = Omit<JSX.HTMLAttributes<HTMLDivElement>, 'role'> & {
  value: string
}

/** An item of a `SortableList`; style it from `data-selected`, `data-grabbed` and `data-dragging`. */
export function SortableItem(props: SortableItemProps) {
  const rest = omit(props, 'style')
  return <Item {...rest} style={props.style || undefined} />
}
