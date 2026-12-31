import { createTypeahead, isTypeaheadKey } from '@ui-sdk/core'
import { createParts } from '@ui-sdk/solid/primitive'
import {
  createEffect,
  createMemo,
  createProjection,
  createRenderEffect,
  createSignal,
  For,
  onSettled,
  untrack
} from 'solid-js'
import type { JSX } from '@solidjs/web'
import { hintRef } from './overlays/hint'
import { keyboardPlatform, type KeyboardPlatform } from './keyboard-key'
import { createRowPool } from './row-pool'
import { virtualTree, type TreeAgentItem } from './virtual-tree.primitive'
import { classes } from './classes'
import { whileShown } from './view-shown'

const { Root } = createParts(virtualTree, { root: 'div' })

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
  /** The height that the first rows fill, before the tree knows its own. */
  expectedHeight?: number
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
  rowTooltip?: (item: T) => string | undefined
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

/** Where each row stands in the hierarchy, by row. Rows only name their level. */
type Hierarchy = {
  levels: Uint16Array
  /** The row that contains this one, or -1. */
  parents: Int32Array
  /** From 1, among the rows with the same parent. */
  positions: Int32Array
  /** How many rows a parent has; those without one count at 0, those of row `n` at `n + 1`. */
  counts: Int32Array
}

function readHierarchy<T>(items: readonly T[], levelOf?: (item: T) => number | undefined) {
  const count = items.length
  const hierarchy: Hierarchy = {
    levels: new Uint16Array(count),
    parents: new Int32Array(count),
    positions: new Int32Array(count),
    counts: new Int32Array(count + 1)
  }
  const path: number[] = []
  for (let row = 0; row < count; row++) {
    const level = Math.min(path.length + 1, Math.max(1, levelOf?.(items[row]!) ?? 1))
    const parent = level > 1 ? path[level - 2]! : -1
    path.length = level - 1
    path.push(row)
    hierarchy.levels[row] = level
    hierarchy.parents[row] = parent
    hierarchy.positions[row] = ++hierarchy.counts[parent + 1]!
  }
  return hierarchy
}

type Attributes = Record<string, string | number | undefined>
/** Writes the attributes that differ from `before`. Those that are undefined go away. */
function writeAttributes(element: Element, next: Attributes, before: Attributes = {}) {
  for (const name in next) {
    const value = next[name]
    if (value === before[name]) continue
    if (value === undefined) element.removeAttribute(name)
    else element.setAttribute(name, String(value))
  }
}

const ariaState = (state: boolean | undefined) =>
  state === undefined ? undefined : state ? 'true' : 'false'

/** How a row looks now, in bits. */
const SELECTED = 1
const FOCUSED = 2
const EXPANDED = 4
/** These states came with another row, so they must not fade in or out like a change of the same row. */
const MOVED = 8
/** Tab enters the tree here. */
const TAB_STOP = 16

/**
 * A windowed flat tree with the selection model of a file explorer. Callers own rows and expansion.
 * It reuses a fixed set of row elements, so what `renderRow` returns has to follow its context:
 * the same row content shows other items as the tree scrolls.
 */
export function VirtualTree<T>(props: VirtualTreeProps<T>) {
  let element: HTMLDivElement | undefined
  let anchor: string | null = null
  const [localFocused, setLocalFocused] = createSignal<string | null>(null)
  const [localSelection, setLocalSelection] = createSignal<readonly string[]>([])
  const [scrollTop, setScrollTop] = createSignal(0)
  const [viewportHeight, setViewportHeight] = createSignal(
    untrack(() => props.expectedHeight ?? 400)
  )
  /** Whether the observer reported a height since the tree became visible. */
  let measured = false
  /** The row that holds the page's focus, itself or in one of its controls. It keeps its element. */
  const [held, setHeld] = createSignal<string | null>(null)
  const items = whileShown(() => props.items)
  const height = () => Math.max(1, props.rowHeight ?? 24)
  const focused = () => (props.focused === undefined ? localFocused() : props.focused)
  const selection = () => props.selection ?? localSelection()
  const selected = createMemo(() => new Set(selection()))
  const indexByKey = createMemo(
    () => new Map(items().map((item, index) => [props.itemKey(item), index]))
  )
  const focusedIndex = () => (focused() == null ? -1 : (indexByKey().get(focused()!) ?? -1))
  const selectable = (item: T | undefined): item is T =>
    item !== undefined && !props.rowDisabled?.(item) && (props.isSelectable?.(item) ?? true)
  const hierarchy = createMemo(() => readHierarchy(items(), props.rowLevel))
  const enabled = (row: number) => row >= 0 && !props.rowDisabled?.(items()[row]!)
  const nextEnabled = (from: number, step: 1 | -1) => {
    for (let row = from; row >= 0 && row < items().length; row += step) if (enabled(row)) return row
    return -1
  }
  /** Where Tab enters the tree. */
  const tabStop = createMemo(() => {
    for (const key of [held(), focused(), selection()[0]]) {
      const row = key == null ? undefined : indexByKey().get(key)
      if (row !== undefined && enabled(row)) return row
    }
    return nextEnabled(0, 1)
  })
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
      return index === undefined ? [] : [items()[index]!]
    })
  const pool = createRowPool({
    count: () => items().length,
    rowHeight: height,
    scrollTop,
    viewportHeight,
    overscan: () => Math.max(0, props.overscan ?? 8),
    // Giving the element of the focused row to another one would move the focus.
    pinned: () => indexByKey().get(held() ?? '') ?? -1,
    keys: {
      keyOf: row => props.itemKey(items()[row]!),
      rowOf: key => indexByKey().get(key)
    }
  })
  /** The key and look of each slot when `looks` last ran. Reading them from the store costs more. */
  const lookKeys: (string | undefined)[] = []
  const lastLooks: number[] = []
  /**
   * How each row element looks, by slot. One pass works it out for all of them and tells only
   * those that changed, so moving the cursor updates the row it leaves and the row it enters.
   */
  const looks = createProjection<number[]>(draft => {
    const rows = pool.shown()
    const all = items()
    const chosen = selected()
    const cursor = focused()
    const stop = tabStop()
    for (let slot = 0; slot < rows.length; slot++) {
      const row = rows[slot]!
      const item = row < 0 ? undefined : all[row]
      let look = 0
      let key: string | undefined
      if (item !== undefined) {
        key = props.itemKey(item)
        if (chosen.has(key)) look |= SELECTED
        if (key === cursor) look |= FOCUSED
        if (props.rowExpanded?.(item)) look |= EXPANDED
      }
      const before = lastLooks[slot]
      const states = SELECTED | FOCUSED | EXPANDED
      if (before !== undefined) {
        const changed = (before & states) !== look
        if (key === lookKeys[slot] ? !changed && before & MOVED : changed) look |= MOVED
      }
      if (row >= 0 && row === stop) look |= TAB_STOP
      lookKeys[slot] = key
      if (look !== before) draft[slot] = lastLooks[slot] = look
    }
  }, [])
  function scrollToIndex(index: number, align: 'auto' | 'center' | 'start' = 'auto') {
    if (!element || index < 0 || index >= items().length) return
    const viewport = measured ? viewportHeight() : element.clientHeight || viewportHeight()
    const top = index * height() + 4
    const bottom = top + height()
    let to = scrollTop()
    if (align === 'center') to = top - (viewport - height()) / 2
    else if (align === 'start') to = top - 4
    else if (top < to) to = top
    else if (bottom > to + viewport) to = bottom - viewport
    to = Math.max(0, to)
    // Reading the position back makes the browser lay out the page, so leave it alone if it fits.
    if (to === scrollTop()) return
    element.scrollTop = to
    // A hidden tree can't scroll yet. The observer below scrolls it once it shows.
    setScrollTop(element.clientHeight ? element.scrollTop : to)
  }
  function scrollToKey(key: string, align: 'auto' | 'center' | 'start' = 'auto') {
    const index = indexByKey().get(key)
    if (index !== undefined) scrollToIndex(index, align)
  }
  function rowElement(key: string) {
    return element?.querySelector<HTMLElement>(`[data-tree-key="${CSS.escape(key)}"]`) ?? null
  }
  // A row outside the window first gets an element, then focus.
  let pendingFocus: string | null = null
  const focusRow = (key: string) => {
    const row = rowElement(key)
    pendingFocus = row ? null : key
    if (row) row.focus({ preventScroll: true })
    else setHeld(key)
  }
  const focus = () => {
    const row = focusedIndex() < 0 ? tabStop() : focusedIndex()
    if (row >= 0) focusRow(props.itemKey(items()[row]!))
  }
  createEffect(pool.shown, () => {
    if (pendingFocus === null) return
    const row = rowElement(pendingFocus)
    if (!row) return
    pendingFocus = null
    row.focus({ preventScroll: true })
  })
  // When the row with the focus disappears, its neighbor takes the focus.
  let heldRow = -1
  createEffect(
    () => {
      const key = held()
      return key === null ? null : { key, row: indexByKey().get(key) ?? -1 }
    },
    place => {
      if (place === null || place.row >= 0) {
        heldRow = place?.row ?? -1
        return
      }
      if (heldRow < 0) return
      const before = heldRow
      heldRow = -1
      untrack(() => {
        setHeld(null)
        const lost = document.activeElement
        if (lost !== document.body && !element?.contains(lost)) return
        const row = Math.min(before, items().length - 1)
        const next = focusedIndex() >= 0 ? focusedIndex() : nextEnabled(row, -1)
        if (next >= 0) focusRow(props.itemKey(items()[next]!))
      })
    }
  )
  function reveal(key: string, options: VirtualTreeRevealOptions = {}) {
    const index = indexByKey().get(key)
    if (index === undefined) return false
    changeFocus(key)
    if (options.select !== false && selectable(items()[index])) {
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
    return index === undefined ? null : items()[index]!
  }
  function rangeKeys(key: string, target: string) {
    const from = indexByKey().get(key) ?? indexByKey().get(target) ?? 0
    const to = indexByKey().get(target) ?? from
    return items()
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
  /** Moves the cursor to a row, and with it the selection unless a modifier keeps that in place. */
  function moveTo(row: number, event: KeyboardEvent) {
    event.preventDefault()
    const item = items()[row]!
    const key = props.itemKey(item)
    changeFocus(key)
    scrollToIndex(row)
    if (selectable(item) && (!(event.ctrlKey || event.metaKey) || event.shiftKey))
      select(key, event)
    focusRow(key)
  }
  const typeahead = createTypeahead()
  /** Arrows, Home, End and typeahead start at the row with the focus. */
  function navigate(event: KeyboardEvent, from: number) {
    if (event.altKey) return
    let to = -1
    switch (event.key) {
      case 'ArrowDown':
        to = nextEnabled(from + 1, 1)
        break
      case 'ArrowUp':
        to = nextEnabled(from - 1, -1)
        break
      case 'Home':
        to = nextEnabled(0, 1)
        break
      case 'End':
        to = nextEnabled(items().length - 1, -1)
        break
      case 'ArrowRight': {
        const child = nextEnabled(from + 1, 1)
        if (props.rowExpanded?.(items()[from]!) && hierarchy().parents[child] === from) to = child
        break
      }
      case 'ArrowLeft':
        to = hierarchy().parents[from]!
        break
      default:
        if (isTypeaheadKey(event))
          to = typeahead(
            event.key,
            items().map((item, row) => (enabled(row) ? (props.typeAheadLabel?.(item) ?? '') : '')),
            from
          )
    }
    if (to >= 0) moveTo(to, event)
  }
  /**
   * The explorer's own keys. They act on the tree's cursor, which a host may clear while a row
   * keeps DOM focus.
   */
  function keyDown(event: KeyboardEvent) {
    const index = focusedIndex()
    const item = items()[index] ?? null
    props.onKeyDown?.(event, item, selectedItems())
    if (event.defaultPrevented) return
    const primary = event.ctrlKey || event.metaKey
    const page = Math.max(1, Math.floor(viewportHeight() / height()) - 1)
    switch (event.key) {
      case 'PageDown':
      case 'PageUp': {
        event.preventDefault()
        const direction = event.key === 'PageDown' ? 1 : -1
        let next = Math.max(0, Math.min(items().length - 1, Math.max(0, index) + direction * page))
        while (next >= 0 && next < items().length && !selectable(items()[next])) next += direction
        if (next < 0 || next >= items().length) {
          next -= direction
          while ((next - index) * direction > 0 && !selectable(items()[next])) next -= direction
          if ((next - index) * direction <= 0) return
        }
        const target = items()[next]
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
        // Expansion is the caller's. A key that changes nothing there moves into the first child
        // or out to the parent.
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
      changeSelection(items().filter(selectable).map(props.itemKey))
    }
  }
  // The browser moves a list that got shorter one frame late, which would show an empty tree.
  createEffect(
    () => Math.max(0, items().length * height() + 8 - viewportHeight()),
    limit => {
      if (!element || untrack(scrollTop) <= limit) return
      element.scrollTop = limit
      setScrollTop(limit)
    }
  )
  const rowOf = (event: Event) =>
    (event.target as Element).closest?.<HTMLElement>('[data-tree-key]') ?? null
  function focusIn(event: FocusEvent) {
    const key = rowOf(event)?.dataset.treeKey
    if (key === undefined) {
      // The closing overlay that sent focus here may still hold the rows inert this turn.
      queueMicrotask(() => {
        if (document.activeElement === element) untrack(focus)
      })
      return
    }
    setHeld(key)
    // Tab can enter at any row; that one becomes the cursor.
    if (rowOf(event) === event.target && key !== focused()) changeFocus(key)
  }
  function focusOut() {
    // A window that loses focus keeps the focused element for its return.
    queueMicrotask(() => {
      if (!element?.contains(document.activeElement)) setHeld(null)
    })
  }
  function rootKeyDown(event: KeyboardEvent) {
    const row = rowOf(event)
    // Inline controls own their keys.
    if (row ? interactive(event.target, row) : event.target !== element) return
    keyDown(event)
    const from = row ? indexByKey().get(row.dataset.treeKey!) : undefined
    if (!event.defaultPrevented && from !== undefined) navigate(event, from)
  }
  /** `inert` only stops people. Scripts and agents that click an action of a disabled row stop here. */
  function blockInert(event: Event) {
    if (!(event.target as Element).closest('[data-tree-action][inert]')) return
    event.preventDefault()
    event.stopImmediatePropagation()
  }
  function click(event: MouseEvent) {
    const row = rowOf(event)
    if (!row || event.defaultPrevented || interactive(event.target, row)) return
    if (!row.contains(document.activeElement)) row.focus({ preventScroll: true })
    const item = itemFromEvent(event)
    if (
      !selectable(item ?? undefined) ||
      event.button !== 0 ||
      event.shiftKey ||
      (props.multiselect && (event.ctrlKey || event.metaKey))
    )
      return
    props.onOpen?.(item!, {
      pinned: event.detail >= 2,
      side: event.altKey,
      repeat: event.detail >= 2
    })
  }
  onSettled(() => {
    const observer =
      typeof ResizeObserver === 'undefined'
        ? undefined
        : new ResizeObserver(([entry]) => {
            const { height } = entry!.contentRect
            const shown = height > 0
            // Hiding a tree makes the browser forget its position and reports no height. The tree
            // keeps both, and with them its rows, so showing it again costs nothing.
            if (shown) {
              if (!measured) element!.scrollTop = untrack(scrollTop)
              setViewportHeight(height)
            }
            measured = shown
          })
    if (element) {
      observer?.observe(element)
      element.addEventListener('contextmenu', contextMenu, true)
      element.addEventListener('click', blockInert, true)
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
      element?.removeEventListener('click', blockInert, true)
    }
  })

  function agentRows(): TreeAgentItem[] {
    const { parents } = hierarchy()
    const nodes = items().map((item): TreeAgentItem => {
      const expanded = props.rowExpanded?.(item)
      return {
        value: props.itemKey(item),
        label: props.typeAheadLabel?.(item) ?? '',
        disabled: props.rowDisabled?.(item) || undefined,
        expanded,
        children: expanded === undefined ? undefined : []
      }
    })
    return nodes.filter((node, row) => {
      const parent = nodes[parents[row]!]
      if (parent) (parent.children ??= []).push(node)
      return !parent
    })
  }

  function Row(row: { slot: number }) {
    const index = createMemo(() => pool.rowAt(row.slot))
    const shown = () => index() >= 0
    // A hidden row keeps what it showed last.
    const item = createMemo<T>(before => (shown() ? items()[index()]! : before!))
    const look = () => looks[row.slot] ?? 0
    const isSelected = createMemo(() => (look() & SELECTED) !== 0)
    const isFocused = createMemo(() => (look() & FOCUSED) !== 0)
    const hint = props.rowTooltip
      ? hintRef({
          get content() {
            return shown() ? props.rowTooltip?.(item()) : undefined
          }
        })
      : undefined
    let self!: HTMLDivElement
    const view = (
      <div
        ref={(node: HTMLDivElement) => {
          self = node
          hint?.(node)
        }}
        role="treeitem"
        data-sidebar-row=""
        class={classes(
          'salp-virtual-tree-row group/tree-item absolute inset-x-0 min-w-0 outline-none [contain:layout_style] [&[hidden]]:hidden',
          props.rowClass
        )}
        style={{ top: `${index() * height() + 4}px`, height: `${height()}px` }}
      >
        {props.renderRow({
          get item() {
            return item()
          },
          get index() {
            return index()
          },
          get selected() {
            return isSelected()
          },
          get focused() {
            return isFocused()
          }
        })}
      </div>
    )
    // Scrolling gives an element to another row, which changes most of these. As attributes of the
    // element above, each would read the row and its place for itself.
    createRenderEffect(
      () => {
        const at = index()
        const entry = item()
        const bits = look()
        const { levels, parents, positions, counts } = hierarchy()
        return {
          hidden: at < 0 ? '' : undefined,
          tabindex: bits & TAB_STOP ? 0 : -1,
          'aria-level': levels[at],
          'aria-posinset': positions[at],
          'aria-setsize': at < 0 ? undefined : counts[parents[at]! + 1],
          'aria-expanded': ariaState(props.rowExpanded?.(entry)),
          'aria-selected': selectable(entry) ? ariaState((bits & SELECTED) !== 0) : undefined,
          'aria-disabled': props.rowDisabled?.(entry) ? 'true' : undefined,
          'data-tree-key': at < 0 ? undefined : props.itemKey(entry),
          'data-index': at,
          'data-selected': bits & SELECTED ? '' : undefined,
          'data-focused': bits & FOCUSED ? '' : undefined,
          'data-moved': bits & MOVED ? '' : undefined
        }
      },
      (next, before) => writeAttributes(self, next, before)
    )
    return view
  }

  return (
    <Root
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
      // Focus sent to the tree itself goes on to its row. Tab only stops here while no element shows
      // the row it would enter at.
      tabindex={tabStop() >= 0 && !pool.shown().includes(tabStop()) ? 0 : -1}
      multiple={props.multiselect ?? false}
      value={selection()}
      // Only agents ask here; the tree's own presses and keys follow the explorer's model.
      onValueChange={(value: string | readonly string[] | null, details: { cancel(): void }) => {
        details.cancel()
        const keys = (typeof value === 'string' ? [value] : (value ?? [])).filter(key =>
          selectable(items()[indexByKey().get(key) ?? -1])
        )
        changeSelection(keys, keys.at(-1) ?? null)
      }}
      onToggle={(key: string, open: boolean) => {
        const item = items()[indexByKey().get(key) ?? -1]
        if (item === undefined || props.rowExpanded?.(item) !== !open) return
        if (open) props.onExpand?.(item)
        else props.onCollapse?.(item)
      }}
      rows={() => untrack(agentRows)}
      onScroll={() => setScrollTop(element!.scrollTop)}
      onMouseDown={mouseDown}
      onClick={click}
      onKeyDown={rootKeyDown}
      onFocusIn={focusIn}
      onFocusOut={focusOut}
    >
      <div
        role="presentation"
        class="relative min-w-full"
        style={{ height: `${items().length * height() + 8}px` }}
      >
        <For each={pool.slots()}>{slot => <Row slot={slot} />}</For>
      </div>
    </Root>
  )
}
