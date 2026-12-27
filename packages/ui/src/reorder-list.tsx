import { For, omit } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { createParts } from '@ui-sdk/solid/primitive'
import { reorderList } from './reorder-list.primitive'

const { Root, Item, Handle } = createParts(reorderList, {
  root: 'div',
  item: 'div',
  handle: 'button'
})

type Move = { key: string; from: number; to: number }

export type ReorderListProps = Omit<
  JSX.HTMLAttributes<HTMLDivElement>,
  'role' | 'onChange' | 'children' | 'style'
> & {
  /** Every item's key in the order they show. */
  value: readonly string[]
  /** An item was dropped somewhere new: `moved.key` went from index `from` to `to`. */
  onValueChange(value: string[], moved: Move): void
  disabled?: boolean
  itemLabel?: (key: string) => string | undefined
  /** Renders one `ReorderItem` with that key, in the order it shows now. */
  children: (key: string) => JSX.Element
  style?: JSX.CSSProperties
}

/**
 * ui-sdk's reorder for items that hold their own controls: each item moves by its
 * `ReorderHandle`, dragged or picked up with Space and moved with the arrows.
 */
export function ReorderList(props: ReorderListProps) {
  const rest = omit(props, 'value', 'onValueChange', 'disabled', 'itemLabel', 'children', 'style')
  let moved: Move | undefined
  return (
    <Root
      {...rest}
      style={props.style}
      value={[...props.value]}
      disabled={props.disabled ?? false}
      itemLabel={props.itemLabel}
      onItemMove={(move: Move) => (moved = move)}
      onValueChange={(value: string[], details: { cancel(): void }) => {
        details.cancel()
        const move = moved
        moved = undefined
        if (move) props.onValueChange(value, move)
      }}
    >
      {state => <For each={state.order}>{key => props.children(key)}</For>}
    </Root>
  )
}

export type ReorderItemProps = Omit<JSX.HTMLAttributes<HTMLDivElement>, 'role' | 'style'> & {
  value: string
  style?: JSX.CSSProperties
}

/** An item of a `ReorderList`; style a move from `data-grabbed` and `data-dragging`. */
export function ReorderItem(props: ReorderItemProps) {
  return <Item {...props} />
}

export type ReorderHandleProps = Omit<JSX.HTMLAttributes<HTMLButtonElement>, 'style'> & {
  /** The key of the item it moves. */
  value: string
  style?: JSX.CSSProperties
}

/** The grip that moves its item; name it, like "Move command 2". */
export function ReorderHandle(props: ReorderHandleProps) {
  return <Handle {...props} />
}
