/**
 * Shared vocabulary for sidebar views. Every pane in the activity rail is
 * composed from the same primitives (`SidebarView`, `SidebarSections`,
 * `Tree`, `TreeRow`) and describes its toolbar buttons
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

/** Row height shared by every tree and list in the sidebar (px). */
export const SIDEBAR_ROW_HEIGHT = 26
/** Option toggle rendered inside a {@link SidebarFilterInput} (match case, regex…). */
export type SidebarFilterToggle = {
  id: string
  label: string
  icon: string
  active: boolean
  toggle: () => void
}
