/**
 * Shared vocabulary for sidebar views. Every pane in the activity rail is
 * composed from the same primitives (`SidebarView`, `SidebarSections`,
 * `SidebarVirtualList`, `SidebarTreeRow`) and describes its toolbar buttons
 * as plain {@link SidebarAction} data.
 */

export type SidebarActionColor = 'primary' | 'neutral' | 'error' | 'success' | 'warning'

export type SidebarAction = {
  id: string
  label: string
  icon: string
  run: () => void | Promise<void>
  /** Display key parts, e.g. `['meta', 'enter']`. */
  kbds?: string[]
  disabled?: boolean
  loading?: boolean
  /** Toggle state; renders the button as pressed. */
  active?: boolean
  color?: SidebarActionColor
  /** Render inside the trailing "More Actions" menu instead of inline. */
  overflow?: boolean
  /** Overflow menu section; consecutive actions with the same group share a section. */
  group?: string
  hidden?: boolean
}

/** Git-style decoration shown next to tree labels. */
export type SidebarDecorationTone =
  | 'modified'
  | 'added'
  | 'deleted'
  | 'conflict'
  | 'renamed'
  | 'ignored'

export const DECORATION_TEXT_CLASS: Record<SidebarDecorationTone, string> = {
  modified: 'text-amber-600 dark:text-amber-400',
  added: 'text-emerald-600 dark:text-emerald-400',
  renamed: 'text-sky-600 dark:text-sky-400',
  deleted: 'text-red-600 dark:text-red-400',
  conflict: 'text-fuchsia-600 dark:text-fuchsia-400',
  ignored: 'text-dimmed'
}

/** Row height shared by every tree and list in the sidebar (px). */
export const SIDEBAR_ROW_HEIGHT = 26
/** Indentation per tree level (px). */
export const SIDEBAR_INDENT = 12

/** Option toggle rendered inside a {@link SidebarFilterInput} (match case, regex…). */
export type SidebarFilterToggle = {
  id: string
  label: string
  icon: string
  active: boolean
  toggle: () => void
}

export type SidebarListOpenOptions = {
  /** Double-click / Enter pins the editor instead of opening a preview. */
  pinned: boolean
  /** Alt/Ctrl+Enter or modifier-click opens to the side. */
  side: boolean
  /** Second click of a double-click (folders should not toggle again). */
  repeat: boolean
}

/** Methods exposed by `SidebarVirtualList` (use for template refs). */
export type SidebarVirtualListApi = {
  scrollToIndex(index: number, align?: 'auto' | 'center' | 'start'): void
  scrollToKey(key: string, align?: 'auto' | 'center' | 'start'): void
  reveal(
    key: string,
    options?: { select?: boolean; focus?: boolean; align?: 'auto' | 'center' | 'start' }
  ): boolean
  focus(): void
  itemFromEvent(event: Event): unknown
  openContextMenuAt(element: HTMLElement | null): void
  rowElement(key: string): HTMLElement | null
  readonly element: HTMLElement | null
}
