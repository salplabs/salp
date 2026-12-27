import { For, omit } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { createParts } from '@ui-sdk/solid/primitive'
import { sortable } from './sortable'

const { Root, Item } = createParts(sortable, { root: 'div', item: 'div' })

export type SortableListProps = Omit<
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
  onValueChange(value: string[], moved: { key: string; from: number; to: number }): boolean | void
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
  let moved: { key: string; from: number; to: number } | undefined
  return (
    <Root
      {...rest}
      style={props.style || undefined}
      aria-label={props.ariaLabel}
      value={[...props.value]}
      onItemMove={(move: { key: string; from: number; to: number }) => {
        // The host applies the move here, so a refusal is known before the drop is announced.
        const value = [...props.value]
        value.splice(move.to, 0, ...value.splice(move.from, 1))
        const taken = props.onValueChange(value, move) !== false
        moved = taken ? move : undefined
        return taken
      }}
      onValueChange={(_: string[], details: { cancel(): void }) => {
        details.cancel()
        const move = moved
        moved = undefined
        if (!move) return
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

export type SortableItemProps = Omit<JSX.HTMLAttributes<HTMLDivElement>, 'role'> & {
  value: string
}

/** An item of a `SortableList`; style it from `data-selected`, `data-grabbed` and `data-dragging`. */
export function SortableItem(props: SortableItemProps) {
  const rest = omit(props, 'style')
  return <Item {...rest} style={props.style || undefined} />
}
