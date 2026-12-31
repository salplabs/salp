import type { Theme } from '@salplabs/catena'
import { readGraphTheme } from '@salplabs/ui/graph-theme'

export const flowTheme = (parent: HTMLElement): Theme =>
  readGraphTheme(parent, ({ accent, danger, info, muted, success, warning }) => ({
    // Default components, component, group, event, steps, mentioned.
    kinds: [muted, info, success, warning, accent, muted],
    // None, event, group, steps, response, trigger, event, added, removed, steps.
    pins: [muted, warning, success, accent, warning, info, warning, success, danger, accent],
    // Triggers, adds, removes, continues.
    wires: [warning, success, danger, accent],
    dashed: [false, false, true, false]
  }))
