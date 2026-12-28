import { panelWindow } from './panel-window'
import { createEffect, createMemo, createSignal, For, onSettled, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'
import {
  createTreeController,
  Tree as UiTree,
  TreeItem as UiTreeItem,
  TreeItemLabel as UiTreeItemLabel,
  type TreeItemData
} from '@ui-sdk/solid/tree'
import { Tooltip } from './overlays/tooltip'
import { keyboardPlatform, type KeyboardPlatform } from './keyboard-key'
import { classes } from './classes'

/**
 * The key that renames a tree row: Enter on Apple platforms, like Finder, and F2 elsewhere, where
 * Enter opens. F2 renames on every platform.
 */
export function treeRenameKey(platform: KeyboardPlatform = keyboardPlatform()): 'Enter' | 'F2' {
  return platform === 'mac' ? 'Enter' : 'F2'
}

export type VirtualTreeOpenOptions = { pinned: boolean; side: boolean; repeat: boolean }
export type VirtualTreeRevealOptions = {
  focus?: boolean
  select?: boolean
  align?: 'auto' | 'center' | 'start'
}
export type VirtualTreeHandle<T> = {
  readonly element: HTMLDivElement | undefined
  focus: () => void
  reveal: (key: string, options?: VirtualTreeRevealOptions) => boolean
  scrollToKey: (key: string, align?: 'auto' | 'center' | 'start') => void
  scrollToIndex: (index: number, align?: 'auto' | 'center' | 'start') => void
  itemFromEvent: (event: Event) => T | null
  rowElement: (key: string) => HTMLElement | null
  openContextMenuAt: (element?: HTMLElement | null) => void
}
export type VirtualTreeRow<T> = {
  /** Reactive properties: read from this context in JSX rather than destructuring it. */
  readonly item: T
  readonly index: number
  readonly selected: boolean
  readonly focused: boolean
}
export type VirtualTreeProps<T> = {
  id?: string
  items: readonly T[]
  itemKey: (item: T) => string
  label: string
  rowHeight?: number
  overscan?: number
  multiselect?: boolean
  isSelectable?: (item: T) => boolean
  /** Disabled rows are unavailable; nonselectable rows may still contain enabled input controls. */
  rowDisabled?: (item: T) => boolean
  typeAheadLabel?: (item: T) => string
  rowLevel?: (item: T) => number | undefined
  rowExpanded?: (item: T) => boolean | undefined
  focused?: string | null
  selection?: readonly string[]
  onFocusedChange?: (key: string | null) => void
  /** The selected interaction target, or null when it was deselected. */
  onSelectionChange?: (keys: string[], primary: string | null) => void
  onOpen?: (item: T, options: VirtualTreeOpenOptions) => void
  /**
   * Starts renaming the cursor row from the keyboard: F2, and Enter where {@link treeRenameKey}
   * names it and at most that row is selected. There ⌘↓ opens the row instead, like Finder.
   */
  onRename?: (item: T) => void
  onExpand?: (item: T) => void
  onCollapse?: (item: T) => void
  onKeyDown?: (event: KeyboardEvent, item: T | null, selection: T[]) => void
  /** Runs in capture phase, before a surrounding ContextMenu opens. */
  onContextMenu?: (event: MouseEvent, item: T | null, selection: T[]) => void
  /** Let an interactive row child own its context menu. */
  allowInteractiveContextMenu?: boolean
  renderRow: (context: VirtualTreeRow<T>) => JSX.Element
  /** A hint on the row's tree item, like a full path the row truncates. */
  rowTooltip?: (item: T) => JSX.Element
  ref?: (handle: VirtualTreeHandle<T>) => void
  class?: JSX.ClassValue
  rowClass?: JSX.ClassValue
  busy?: boolean
}

const interactive = (target: EventTarget | null, root?: HTMLElement) =>
  target instanceof Element &&
  target !== root &&
  !!target.closest(
    'input,textarea,select,button,a[href],[contenteditable=""],[contenteditable="true"],[data-tree-action]'
  )

type ItemHandlers = {
  onKeyDown?: (event: KeyboardEvent) => void
  onClick?: (event: MouseEvent) => void
}

function sameStrings(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let index = 0; index < a.length; index++) {
    if (a[index] !== b[index]) return false
  }
  return true
}

function sameTreeData(a: readonly TreeItemData[], b: readonly TreeItemData[]): boolean {
  if (a.length !== b.length) return false
  for (let index = 0; index < a.length; index++) {
    const left = a[index]!
    const right = b[index]!
    if (
      left.value !== right.value ||
      left.label !== right.label ||
      left.disabled !== right.disabled
    ) {
      return false
    }
    if (left.children === undefined || right.children === undefined) {
      if (left.children !== right.children) return false
    } else if (!sameTreeData(left.children, right.children)) {
      return false
    }
  }
  return true
}

/**
 * A windowed flat tree on ui-sdk's Tree: ui-sdk owns focus, arrow keys, typeahead and the ARIA
 * hierarchy; callers own rows, expansion and the file-explorer selection model.
 */
export function VirtualTree<T>(props: VirtualTreeProps<T>) {
  const controller = createTreeController()
  let element: HTMLDivElement | undefined
  let anchor: string | null = null
  const [localFocused, setLocalFocused] = createSignal<string | null>(null)
  const [localSelection, setLocalSelection] = createSignal<readonly string[]>([])
  const [scrollTop, setScrollTop] = createSignal(0)
  const [viewportHeight, setViewportHeight] = createSignal(400)
  const height = () => Math.max(1, props.rowHeight ?? 24)
  const focused = () => (props.focused === undefined ? localFocused() : props.focused)
  const selection = () => props.selection ?? localSelection()
  const selected = createMemo(() => new Set(selection()))
  const indexByKey = createMemo(
    () => new Map(props.items.map((item, index) => [props.itemKey(item), index]))
  )
  const focusedIndex = () => (focused() == null ? -1 : (indexByKey().get(focused()!) ?? -1))
  const selectable = (item: T | undefined): item is T =>
    item !== undefined && !props.rowDisabled?.(item) && (props.isSelectable?.(item) ?? true)
  // ui-sdk learns the whole visible hierarchy from data, so unrendered rows keep their place.
  // A collapsed branch has no known children yet; an expanded one lists the rows beneath it.
  const data = createMemo(
    () => {
      const roots: TreeItemData[] = []
      const parents: TreeItemData[] = []
      for (const item of props.items) {
        const level = Math.min(parents.length + 1, Math.max(1, props.rowLevel?.(item) ?? 1))
        const node: TreeItemData = {
          value: props.itemKey(item),
          label: props.typeAheadLabel?.(item) ?? '',
          disabled: props.rowDisabled?.(item) || undefined,
          children: props.rowExpanded?.(item) === undefined ? undefined : []
        }
        parents.length = level - 1
        const parent = parents[level - 2]
        if (parent) (parent.children ??= []).push(node)
        else roots.push(node)
        parents[level - 1] = node
      }
      return roots
    },
    { equals: sameTreeData }
  )
  const expanded = createMemo(
    () => props.items.filter(item => props.rowExpanded?.(item) === true).map(props.itemKey),
    { equals: sameStrings }
  )
  const changeFocus = (key: string | null) => {
    setLocalFocused(key)
    props.onFocusedChange?.(key)
  }
  const changeSelection = (keys: string[], primary: string | null = focused()) => {
    setLocalSelection(keys)
    props.onSelectionChange?.(keys, primary !== null && keys.includes(primary) ? primary : null)
  }
  const selectedItems = (keys: readonly string[] = selection()) =>
    keys.flatMap(key => {
      const index = indexByKey().get(key)
      return index === undefined ? [] : [props.items[index]!]
    })
  // Rows that stay in view keep their DOM order: moving the focused row's node would blur it.
  let order: string[] = []
  // A row that shows the same item in the same place stays the same object, so nothing in it reruns.
  let shown = new Map<string, { item: T; key: string; index: number }>()
  const rows = createMemo(() => {
    const overscan = Math.max(0, props.overscan ?? 8)
    const { start, end } = panelWindow(
      props.items.length,
      height(),
      scrollTop(),
      viewportHeight(),
      overscan
    )
    const keys = new Set<string>()
    for (let index = start; index < end; index++) keys.add(props.itemKey(props.items[index]!))
    // The focused row keeps DOM focus and the tab stop, so it stays mounted after manual scrolling.
    const active = focusedIndex()
    if (active >= 0) keys.add(props.itemKey(props.items[active]!))
    const kept = order.filter(key => keys.delete(key))
    order = [...kept, ...keys]
    const before = shown
    shown = new Map()
    return order.map(key => {
      const index = indexByKey().get(key)!
      const item = props.items[index]!
      const previous = before.get(key)
      const row =
        previous?.item === item && previous.index === index ? previous : { item, key, index }
      shown.set(key, row)
      return row
    })
  })
  function syncViewport() {
    if (!element) return
    setViewportHeight(element.clientHeight || 400)
    setScrollTop(element.scrollTop)
  }
  function scrollToIndex(index: number, align: 'auto' | 'center' | 'start' = 'auto') {
    if (!element || index < 0 || index >= props.items.length) return
    const viewport = element.clientHeight || viewportHeight()
    const top = index * height() + 4
    const bottom = top + height()
    if (align === 'center') element.scrollTop = Math.max(0, top - (viewport - height()) / 2)
    else if (align === 'start') element.scrollTop = Math.max(0, top - 4)
    else if (top < element.scrollTop) element.scrollTop = top
    else if (bottom > element.scrollTop + viewport) element.scrollTop = bottom - viewport
    setScrollTop(element.scrollTop)
  }
  function scrollToKey(key: string, align: 'auto' | 'center' | 'start' = 'auto') {
    const index = indexByKey().get(key)
    if (index !== undefined) scrollToIndex(index, align)
  }
  function rowElement(key: string) {
    return element?.querySelector<HTMLElement>(`[data-tree-key="${CSS.escape(key)}"]`) ?? null
  }
  // A row focused before it mounts takes focus once it renders.
  let pendingFocus: string | null = null
  const focusRow = (key: string | null) => {
    const row = key === null ? null : rowElement(key)
    if (row) row.focus({ preventScroll: true })
    else pendingFocus = key
  }
  const focus = () => {
    const key = untrack(focused)
    if (key !== null && indexByKey().has(key)) focusRow(key)
    else element?.querySelector<HTMLElement>('[role="treeitem"][tabindex="0"]')?.focus()
  }
  createEffect(rows, () => {
    if (pendingFocus === null) return
    const row = rowElement(pendingFocus)
    if (!row) return
    pendingFocus = null
    row.focus({ preventScroll: true })
  })
  function reveal(key: string, options: VirtualTreeRevealOptions = {}) {
    const index = indexByKey().get(key)
    if (index === undefined) return false
    changeFocus(key)
    if (options.select !== false && selectable(props.items[index])) {
      changeSelection([key], key)
      anchor = key
    }
    scrollToIndex(index, options.align ?? 'center')
    if (options.focus) focusRow(key)
    return true
  }
  function itemFromEvent(event: Event): T | null {
    const row =
      event.target instanceof Element ? event.target.closest<HTMLElement>('[data-tree-key]') : null
    if (!row || !element?.contains(row)) return null
    const index = indexByKey().get(row.dataset.treeKey!)
    return index === undefined ? null : props.items[index]!
  }
  function rangeKeys(key: string, target: string) {
    const from = indexByKey().get(key) ?? indexByKey().get(target) ?? 0
    const to = indexByKey().get(target) ?? from
    return props.items
      .slice(Math.min(from, to), Math.max(from, to) + 1)
      .filter(selectable)
      .map(props.itemKey)
  }
  /** Explorer selection: a move or press replaces it, Shift extends from the anchor, Ctrl or ⌘ toggles. */
  function select(key: string, event: { shiftKey: boolean; metaKey: boolean; ctrlKey: boolean }) {
    const toggle = event.metaKey || event.ctrlKey
    if (props.multiselect && event.shiftKey) {
      anchor ??= focused() ?? key
      const keys = rangeKeys(anchor, key)
      changeSelection(toggle ? [...new Set([...selection(), ...keys])] : keys, key)
    } else if (props.multiselect && toggle) {
      changeSelection(
        selected().has(key) ? selection().filter(entry => entry !== key) : [...selection(), key],
        key
      )
      anchor = key
    } else {
      changeSelection([key], key)
      anchor = key
    }
  }
  function mouseDown(event: MouseEvent) {
    if (interactive(event.target, element)) return
    const item = itemFromEvent(event)
    if (event.button === 0) {
      // Cancelling mousedown would also stop text and pointer drags that start on the row,
      // so only range selection suppresses the default.
      if (event.shiftKey) event.preventDefault()
      if (selectable(item ?? undefined)) {
        changeFocus(props.itemKey(item!))
        select(props.itemKey(item!), event)
      } else if (!event.metaKey && !event.ctrlKey && !event.shiftKey) changeSelection([])
    } else if (
      event.button === 2 &&
      selectable(item ?? undefined) &&
      !selected().has(props.itemKey(item!))
    ) {
      changeFocus(props.itemKey(item!))
      select(props.itemKey(item!), event)
    }
  }
  function openContextMenuAt(
    target: HTMLElement | null = focused() ? rowElement(focused()!) : (element ?? null)
  ) {
    if (!target) return
    const rect = target.getBoundingClientRect()
    target.dispatchEvent(
      new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        clientX: rect.left + Math.min(24, rect.width / 2),
        clientY: rect.bottom - 4,
        button: 2
      })
    )
  }
  function contextMenu(event: Event) {
    const mouse = event as MouseEvent
    if (interactive(mouse.target, element) && !props.allowInteractiveContextMenu) {
      mouse.stopPropagation()
      return
    }
    const item = itemFromEvent(mouse)
    let keys = selection()
    if (selectable(item ?? undefined)) {
      const key = props.itemKey(item!)
      changeFocus(key)
      if (!selected().has(key)) {
        keys = [key]
        changeSelection([key], key)
        anchor = key
      }
    }
    props.onContextMenu?.(mouse, item, selectedItems(keys))
  }
  const renamesOnEnter = () => !!props.onRename && treeRenameKey() === 'Enter'
  /**
   * Keys ui-sdk leaves to the explorer model; arrows, Home, End and typeahead stay with ui-sdk.
   * They act on the tree's cursor, which a host may clear while a row keeps DOM focus.
   */
  function keyDown(event: KeyboardEvent) {
    const index = focusedIndex()
    const item = props.items[index] ?? null
    props.onKeyDown?.(event, item, selectedItems())
    if (event.defaultPrevented) return
    const primary = event.ctrlKey || event.metaKey
    const page = Math.max(1, Math.floor(viewportHeight() / height()) - 1)
    switch (event.key) {
      case 'PageDown':
      case 'PageUp': {
        event.preventDefault()
        const direction = event.key === 'PageDown' ? 1 : -1
        let next = Math.max(
          0,
          Math.min(props.items.length - 1, Math.max(0, index) + direction * page)
        )
        while (next >= 0 && next < props.items.length && !selectable(props.items[next]))
          next += direction
        if (next < 0 || next >= props.items.length) {
          next -= direction
          while ((next - index) * direction > 0 && !selectable(props.items[next])) next -= direction
          if ((next - index) * direction <= 0) return
        }
        const target = props.items[next]
        if (!selectable(target)) return
        const targetKey = props.itemKey(target)
        if (!primary || event.shiftKey) select(targetKey, event)
        changeFocus(targetKey)
        scrollToIndex(next)
        focusRow(targetKey)
        return
      }
      case 'F2':
        if (!props.onRename) return
        event.preventDefault()
        // A held key would land its repeats in the rename input that just opened.
        if (!event.repeat && selectable(item ?? undefined)) props.onRename(item!)
        return
      case 'Enter':
        event.preventDefault()
        if (!selectable(item ?? undefined)) return
        // A multi-selection has no single name to edit, so Enter opens the cursor row instead.
        if (
          renamesOnEnter() &&
          !event.altKey &&
          !primary &&
          !event.shiftKey &&
          selection().every(key => key === props.itemKey(item!))
        ) {
          if (!event.repeat) props.onRename!(item!)
        } else props.onOpen?.(item!, { pinned: true, side: event.altKey || primary, repeat: false })
        return
      case 'ArrowDown':
        // Where Enter renames, ⌘↓ opens. Ctrl+↓ still moves the cursor alone.
        if (renamesOnEnter() && event.metaKey && !event.altKey && !event.shiftKey) {
          event.preventDefault()
          if (selectable(item ?? undefined))
            props.onOpen?.(item!, { pinned: true, side: false, repeat: false })
        }
        return
      case ' ':
        event.preventDefault()
        if (!selectable(item ?? undefined)) return
        if (props.multiselect && primary) select(props.itemKey(item!), event)
        else props.onOpen?.(item!, { pinned: false, side: false, repeat: false })
        return
      case 'Escape':
        if (selection().length > 1) {
          event.preventDefault()
          changeSelection(selectable(item ?? undefined) ? [props.itemKey(item!)] : [])
        }
        return
      case 'ContextMenu':
        event.preventDefault()
        openContextMenuAt()
        return
      case 'F10':
        if (event.shiftKey) {
          event.preventDefault()
          openContextMenuAt()
        }
        return
      case 'ArrowRight':
      case 'ArrowLeft': {
        // Expansion is the caller's. Past an expand or collapse, ui-sdk still moves into the
        // first child or out to the parent.
        if (!item) return
        const forward = event.key === 'ArrowRight'
        if (props.rowExpanded?.(item) === !forward) event.preventDefault()
        if (forward) props.onExpand?.(item)
        else props.onCollapse?.(item)
        return
      }
    }
    if (primary && event.key.toLowerCase() === 'a' && props.multiselect) {
      event.preventDefault()
      changeSelection(props.items.filter(selectable).map(props.itemKey))
    }
  }
  createEffect(
    () => ({ total: props.items.length * height(), viewport: viewportHeight() }),
    ({ total, viewport }) => {
      if (element && element.scrollTop > Math.max(0, total + 8 - viewport)) {
        element.scrollTop = Math.max(0, total + 8 - viewport)
        syncViewport()
      }
    }
  )
  onSettled(() => {
    syncViewport()
    const observer =
      typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(syncViewport)
    // The closing overlay that sent focus here may still hold the rows inert this turn.
    const forward = (event: FocusEvent) => {
      if (event.target === element)
        queueMicrotask(() => {
          if (document.activeElement === element) focus()
        })
    }
    // Tab can enter at ui-sdk's tab stop; that row becomes the cursor.
    const enter = (event: FocusEvent) => {
      const key = (event.target as HTMLElement).dataset?.treeKey
      if (key !== undefined && key !== untrack(focused)) changeFocus(key)
    }
    // An empty tree, or one whose rows haven't mounted, still hears its keys.
    const rootKeyDown = (event: KeyboardEvent) => {
      if (event.target === element) untrack(() => keyDown(event))
    }
    if (element) {
      observer?.observe(element)
      element.addEventListener('contextmenu', contextMenu, true)
      element.addEventListener('focus', forward)
      element.addEventListener('focusin', enter)
      element.addEventListener('keydown', rootKeyDown)
    }
    // Imperative commands intentionally read the current view. Their callers may
    // be effect apply callbacks; those reads must not become reactive dependencies.
    props.ref?.({
      get element() {
        return element
      },
      focus: () => untrack(focus),
      reveal: (key, options) => untrack(() => reveal(key, options)),
      scrollToKey: (key, align) => untrack(() => scrollToKey(key, align)),
      scrollToIndex: (index, align) => untrack(() => scrollToIndex(index, align)),
      itemFromEvent: event => untrack(() => itemFromEvent(event)),
      rowElement,
      openContextMenuAt: target => untrack(() => openContextMenuAt(target))
    })
    return () => {
      observer?.disconnect()
      element?.removeEventListener('contextmenu', contextMenu, true)
      element?.removeEventListener('focus', forward)
      element?.removeEventListener('focusin', enter)
      element?.removeEventListener('keydown', rootKeyDown)
    }
  })

  return (
    <UiTree
      controller={controller}
      ref={(node: HTMLDivElement) => {
        element = node
      }}
      class={classes(
        'salp-virtual-tree relative min-h-0 flex-1 select-none overflow-x-hidden overflow-y-auto outline-none',
        props.class
      )}
      id={props.id}
      aria-label={props.label}
      aria-busy={props.busy ? 'true' : undefined}
      // Focus sent to the tree itself, like a menu handing focus back, goes on to its row.
      tabindex={-1}
      items={data()}
      mode={props.multiselect ? 'multiple' : 'single'}
      focusableWhenDisabled={false}
      activation="manual"
      value={props.multiselect ? [...selection()] : (selection()[0] ?? null)}
      // Selection follows the explorer model below; ui-sdk's toggling presses don't apply.
      // A controller or agent sets it directly.
      onValueChange={(
        value: string | string[] | null,
        details: { reason: string; cancel(): void }
      ) => {
        details.cancel()
        if (details.reason !== 'imperative') return
        const keys = (Array.isArray(value) ? value : value === null ? [] : [value]).filter(key =>
          selectable(props.items[indexByKey().get(key) ?? -1])
        )
        changeSelection(keys, keys.at(-1) ?? null)
      }}
      expanded={expanded()}
      // Expansion is the caller's: a controller or agent asks it through onExpand and onCollapse.
      onExpandedChange={(next: string[], details: { reason: string; cancel(): void }) => {
        details.cancel()
        if (details.reason !== 'imperative') return
        const open = new Set(next)
        for (const item of props.items) {
          const state = props.rowExpanded?.(item)
          if (state === undefined) continue
          const wanted = open.has(props.itemKey(item))
          if (wanted && !state) props.onExpand?.(item)
          else if (!wanted && state) props.onCollapse?.(item)
        }
      }}
      expandOnPress={false}
      onHighlight={(key: string, details: { index: number; event?: Event }) => {
        const index = indexByKey().get(key)
        if (index === undefined) return
        const event = details.event
        changeFocus(key)
        scrollToIndex(index)
        if (event instanceof KeyboardEvent && selectable(props.items[index])) {
          if (!(event.ctrlKey || event.metaKey) || event.shiftKey) select(key, event)
        }
      }}
      onAction={(key: string, details: { event?: Event }) => {
        const index = indexByKey().get(key)
        const item = index === undefined ? undefined : props.items[index]
        const event = details.event
        if (!(event instanceof MouseEvent) || !selectable(item)) return
        if (
          event.button !== 0 ||
          event.shiftKey ||
          (props.multiselect && (event.ctrlKey || event.metaKey))
        )
          return
        props.onOpen?.(item, {
          pinned: event.detail >= 2,
          side: event.altKey,
          repeat: event.detail >= 2
        })
      }}
      onScroll={syncViewport}
      onMouseDown={mouseDown}
    >
      <div
        role="presentation"
        class="relative min-w-full"
        style={{ height: `${props.items.length * height() + 8}px` }}
      >
        <For each={rows()} keyed={row => row.key}>
          {row => {
            const treeItem = (attributes?: JSX.HTMLAttributes<HTMLDivElement>) => (
              <UiTreeItem
                {...attributes}
                value={row().key}
                disabled={props.rowDisabled?.(row().item)}
                render={(part: JSX.HTMLAttributes<HTMLDivElement> & ItemHandlers) => (
                  <div
                    {...part}
                    // Inline controls own their keys and presses; the row's own keys go to the explorer model first.
                    onKeyDown={(event: KeyboardEvent) => {
                      if (interactive(event.target, event.currentTarget as HTMLElement)) return
                      keyDown(event)
                      if (!event.defaultPrevented) part.onKeyDown?.(event)
                    }}
                    onClick={(event: MouseEvent) => {
                      if (interactive(event.target, event.currentTarget as HTMLElement)) return
                      part.onClick?.(event)
                    }}
                    aria-selected={selectable(row().item) ? part['aria-selected'] : undefined}
                  />
                )}
                data-tree-key={row().key}
                data-index={row().index}
                data-sidebar-row=""
                data-selected={selected().has(row().key) ? '' : undefined}
                data-focused={focused() === row().key ? '' : undefined}
                class={classes(
                  'salp-virtual-tree-row group/tree-item absolute inset-x-0 min-w-0 outline-none',
                  props.rowClass
                )}
                style={{ top: `${row().index * height() + 4}px`, height: `${height()}px` }}
              >
                <UiTreeItemLabel
                  render={(part: JSX.HTMLAttributes<HTMLDivElement>) => (
                    <div {...part} class="contents" />
                  )}
                >
                  {props.renderRow({
                    get item() {
                      return row().item
                    },
                    get index() {
                      return row().index
                    },
                    get selected() {
                      return selected().has(row().key)
                    },
                    get focused() {
                      return focused() === row().key
                    }
                  })}
                </UiTreeItemLabel>
              </UiTreeItem>
            )
            const hint = () => props.rowTooltip?.(row().item)
            return props.rowTooltip ? (
              <Tooltip
                content={hint()}
                disabled={hint() == null || hint() === ''}
                trigger={attributes => treeItem(attributes as JSX.HTMLAttributes<HTMLDivElement>)}
              />
            ) : (
              treeItem()
            )
          }}
        </For>
      </div>
    </UiTree>
  )
}
