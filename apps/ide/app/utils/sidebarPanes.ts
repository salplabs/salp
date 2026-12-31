/**
 * Declarative secondary sidebar panes (activity-rail content).
 *
 * To add a pane: add its id + definition here, then map the id to a view
 * component in `components/sidebar/sidebarPaneViews.ts`. Views compose the
 * shared primitives in `components/sidebar/` and read project state through
 * `useSidebarHost()`; the shell, activity rail, View menu, command palette
 * and keybinding pick the pane up automatically.
 */
import type { ShellRegionId, ShellViewDescriptor } from '@salplabs/ide-core/layout'
import type { ActionKeybind } from './actions'

type BuiltinSidebarPaneId =
  | 'explorer'
  | 'search'
  | 'sourceControl'
  | 'agent'
  | 'worlds'
  | 'extensions'
export type SidebarPaneId = BuiltinSidebarPaneId | `extension.${string}`

/** Each shell region is one resizable island column; these are their size-storage ids. */
const IDE_SIDEBAR_CONTENT_STORAGE_ID = 'sidebar-content'
export const IDE_SIDEBAR_REGION_STORAGE_IDS: Record<ShellRegionId, string> = {
  left: IDE_SIDEBAR_CONTENT_STORAGE_ID,
  right: `${IDE_SIDEBAR_CONTENT_STORAGE_ID}-right`
}

type IdeSidebarPaneDef = {
  id: SidebarPaneId
  /** Activity-rail / mobile label. */
  label: string
  icon: string
  /** Default keybinding to show (or toggle) the pane. */
  keybind?: ActionKeybind
  mobile?: boolean
  /** Island the pane docks in until the user moves it. Defaults to left. */
  defaultRegion?: ShellRegionId
}

export const IDE_SIDEBAR_PANES: Record<SidebarPaneId, IdeSidebarPaneDef> = {
  explorer: {
    id: 'explorer',
    label: 'Explorer',
    icon: 'i-lucide-files',
    keybind: { key: 'e', primary: true, shift: true }
  },
  search: {
    id: 'search',
    label: 'Search',
    // ⇧⌘F belongs to the "Find in Files" command, which opens this pane.
    icon: 'i-lucide-search'
  },
  sourceControl: {
    id: 'sourceControl',
    label: 'Source Control',
    mobile: false,
    icon: 'i-lucide-git-branch',
    keybind: { key: 'g', primary: true, shift: true }
  },
  agent: {
    id: 'agent',
    label: 'Agent',
    mobile: false,
    icon: 'i-lucide-bot',
    // No default keybinding: ⌘I opens the agent's panel, and ⇧⌘L belongs to the code editor.
    defaultRegion: 'right'
  },
  worlds: {
    id: 'worlds',
    label: 'World Explorer',
    mobile: false,
    icon: 'i-lucide-globe-2'
  },
  extensions: {
    id: 'extensions',
    label: 'Extensions',
    icon: 'i-lucide-puzzle',
    keybind: { key: 'x', primary: true, shift: true }
  }
}

export const IDE_SIDEBAR_PANE_ORDER: SidebarPaneId[] = [
  'explorer',
  'search',
  'sourceControl',
  'agent',
  'worlds',
  'extensions'
]

export const IDE_SHELL_VIEWS: ShellViewDescriptor<SidebarPaneId>[] = IDE_SIDEBAR_PANE_ORDER.map(
  id => ({
    id,
    defaultRegion: getSidebarPane(id).defaultRegion ?? 'left'
  })
)

export function getSidebarPane(id: SidebarPaneId): IdeSidebarPaneDef {
  const pane = IDE_SIDEBAR_PANES[id]
  if (!pane) throw new Error(`Unknown sidebar: ${id}`)
  return pane
}

export function isSidebarPaneId(value: string): value is SidebarPaneId {
  return value in IDE_SIDEBAR_PANES
}

export function canOpenSidebarPane(id: SidebarPaneId, hasProject: boolean): boolean {
  return hasProject && isSidebarPaneId(id)
}

const registryListeners = new Set<() => void>()
/** Neutral metadata only; the native host owns extension rendering and lifetime. */
export function registerSidebarPane(pane: IdeSidebarPaneDef): () => void {
  if (!pane.id.startsWith('extension.') || isSidebarPaneId(pane.id))
    throw new Error(`Sidebar already registered or reserved: ${pane.id}`)
  IDE_SIDEBAR_PANES[pane.id] = pane
  IDE_SIDEBAR_PANE_ORDER.push(pane.id)
  const view = { id: pane.id, defaultRegion: pane.defaultRegion ?? 'left' } as const
  IDE_SHELL_VIEWS.push(view)
  for (const listener of [...registryListeners]) listener()
  let retained = true
  return () => {
    if (!retained) return
    retained = false
    if (IDE_SIDEBAR_PANES[pane.id] !== pane) return
    Reflect.deleteProperty(IDE_SIDEBAR_PANES, pane.id)
    IDE_SIDEBAR_PANE_ORDER.splice(IDE_SIDEBAR_PANE_ORDER.indexOf(pane.id), 1)
    IDE_SHELL_VIEWS.splice(IDE_SHELL_VIEWS.indexOf(view), 1)
    for (const listener of [...registryListeners]) listener()
  }
}
export function onSidebarPanesChanged(listener: () => void): () => void {
  registryListeners.add(listener)
  return () => {
    registryListeners.delete(listener)
  }
}
