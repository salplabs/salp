import { createContext, omit, useContext } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Tree as UiTree, TreeItem as UiTreeItem, type TreeItemData } from '@ui-sdk/solid/tree'

export type TreeOutlineNode = {
  value: string
  /** What typeahead matches. */
  label: string
  /** A branch's children; an empty array is a collapsed branch. Leave it out for a leaf. */
  children?: TreeOutlineNode[]
  disabled?: boolean
}
export type TreeOutlineProps = Omit<
  JSX.HTMLAttributes<HTMLDivElement>,
  'role' | 'aria-label' | 'onKeyDown' | 'children'
> & {
  ariaLabel: string
  /** The whole hierarchy, including rows the host hasn't rendered. */
  items: TreeOutlineNode[]
  expanded: readonly string[]
  onExpandedChange(value: string, open: boolean): void
  value: string | null
  /** Arrow keys, typeahead and presses move the selection with focus. */
  onValueChange(value: string): void
  /** Focus moved to a row by key, which a virtualized host scrolls into view so it can mount. */
  onHighlight?: (value: string) => void
  /** Runs before the tree's keys on a row; `preventDefault()` keeps a key from the tree. */
  onRowKeyDown?: (event: KeyboardEvent, value: string) => void
  children?: JSX.Element
}

/** Controls inside a row keep their own keys and presses. */
const INTERACTIVE =
  'input,textarea,select,button,a[href],[contenteditable=""],[contenteditable="true"],.cm-editor,[role="combobox"],[role="slider"],[role="switch"],[role="listbox"],[role="menu"],[data-tree-action]'
const interactive = (target: EventTarget | null, row: Element) =>
  target instanceof Element && target !== row && !!target.closest(INTERACTIVE)

const RowKeys = createContext<(event: KeyboardEvent, value: string) => void>()

/**
 * ui-sdk's tree over rows the host measures and renders itself, like an outline of editors:
 * one tab stop, arrow keys, typeahead and the ARIA hierarchy, with inline controls left alone.
 * Expansion and selection stay with the host.
 */
export function TreeOutline(props: TreeOutlineProps) {
  const rest = omit(
    props,
    'ariaLabel',
    'items',
    'expanded',
    'onExpandedChange',
    'value',
    'onValueChange',
    'onHighlight',
    'onRowKeyDown',
    'children',
    'style'
  )
  return (
    <RowKeys value={(event, value) => props.onRowKeyDown?.(event, value)}>
      <UiTree
        {...rest}
        style={props.style || undefined}
        aria-label={props.ariaLabel}
        items={props.items as TreeItemData[]}
        mode="single"
        activation="automatic"
        expandOnPress={false}
        value={props.value}
        onValueChange={(value: string | null, details: { cancel(): void }) => {
          details.cancel()
          if (value !== null && value !== props.value) props.onValueChange(value)
        }}
        expanded={[...props.expanded]}
        onExpandedChange={(next: string[], details: { cancel(): void }) => {
          details.cancel()
          const open = new Set(next)
          for (const value of props.expanded)
            if (!open.has(value)) props.onExpandedChange(value, false)
          for (const value of next)
            if (!props.expanded.includes(value)) props.onExpandedChange(value, true)
        }}
        onHighlight={(value: string) => props.onHighlight?.(value)}
      >
        {props.children}
      </UiTree>
    </RowKeys>
  )
}

type ItemHandlers = {
  onKeyDown?: (event: KeyboardEvent) => void
  onClick?: (event: MouseEvent) => void
}
export type TreeOutlineItemProps = Omit<JSX.HTMLAttributes<HTMLDivElement>, 'role'> & {
  value: string
  /** The row's accessible name, when its content holds controls. */
  label: string
}

/** A row of a `TreeOutline`. Its controls keep their keys; the row's own keys go to the tree. */
export function TreeOutlineItem(props: TreeOutlineItemProps) {
  const rowKeys = useContext(RowKeys)
  const rest = omit(props, 'value', 'label', 'style')
  return (
    <UiTreeItem
      {...rest}
      value={props.value}
      style={props.style || undefined}
      aria-label={props.label}
      render={(part: JSX.HTMLAttributes<HTMLDivElement> & ItemHandlers) => (
        <div
          {...part}
          onKeyDown={(event: KeyboardEvent) => {
            if (interactive(event.target, event.currentTarget as Element)) return
            rowKeys?.(event, props.value)
            if (!event.defaultPrevented) part.onKeyDown?.(event)
          }}
          onClick={(event: MouseEvent) => {
            if (interactive(event.target, event.currentTarget as Element)) return
            part.onClick?.(event)
          }}
        />
      )}
    />
  )
}
