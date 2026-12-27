/** Application-menu tab commands; each targets the focused editor group's active tab. */
export type EditorTabCommand = 'close' | 'closeOthers' | 'closeAll' | 'next' | 'previous'

/**
 * Tabs a command acts on, or null when it has nothing to do. Close commands
 * return the tabs to close; `next`/`previous` return the one tab to select,
 * wrapping around the strip.
 */
export function tabCommandTargets<T extends { id: string }>(
  command: EditorTabCommand,
  tabs: readonly T[],
  active: T | null
): readonly T[] | null {
  switch (command) {
    case 'close':
      return active ? [active] : null
    case 'closeOthers': {
      if (!active) return null
      const others = tabs.filter(tab => tab.id !== active.id)
      return others.length > 0 ? others : null
    }
    case 'closeAll':
      return tabs.length > 0 ? tabs : null
    case 'next':
    case 'previous': {
      if (tabs.length < 2) return null
      const index = active ? tabs.findIndex(tab => tab.id === active.id) : -1
      const delta = command === 'next' ? 1 : -1
      // A hidden active tab (inside a collapsed group) starts from the strip's edge.
      const from = index < 0 ? (delta > 0 ? -1 : tabs.length) : index
      return [tabs[(from + delta + tabs.length) % tabs.length]!]
    }
  }
}
