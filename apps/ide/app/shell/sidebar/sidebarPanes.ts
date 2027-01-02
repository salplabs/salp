import { createSignal, runWithOwner } from '@solidjs/signals'
import { sidebarPanels } from '~/session/workbench/sidebarPanels'
import type { GitStatus } from '@salplabs/ide-runtime/protocol'
import type { ShellRegionId, ShellViewDescriptor } from '@salplabs/ide-core/layout'
import type { ActionKeybind } from '../actions/actions'

export type Pane<Id extends string> = {
  id: Id
  /** Activity-rail / mobile label. */
  label: string
  icon: string
  /** Default keybinding to show (or toggle) the pane. */
  keybind?: ActionKeybind
  badge?(sources: { dirtyCount(): number; gitStatus(): GitStatus | null }): number
  mobile?: boolean
  /** Island the pane docks in until the user moves it. Defaults to left. */
  defaultRegion?: ShellRegionId
}

const builtins = [
  {
    id: 'explorer',
    label: 'Explorer',
    icon: 'i-lucide-files',
    keybind: { key: 'e', primary: true, shift: true },
    badge: ({ dirtyCount }) => dirtyCount()
  },
  ...sidebarPanels
] as const satisfies readonly Pane<string>[]

export const sidebarPanelIds = sidebarPanels.map(panel => panel.id)
export type SidebarPaneId = (typeof builtins)[number]['id'] | `extension.${string}`
type SidebarPaneDef = Pane<SidebarPaneId>
const panes = new Map<string, SidebarPaneDef>(builtins.map(pane => [pane.id, pane]))
export const IDE_SIDEBAR_PANE_ORDER: SidebarPaneId[] = []
export const IDE_SHELL_VIEWS: ShellViewDescriptor<SidebarPaneId>[] = []
const registryListeners = new Set<() => void>()
const [panesRevision, setPanesRevision] = createSignal(0)

function publishPanes(notify = true) {
  IDE_SIDEBAR_PANE_ORDER.length = IDE_SHELL_VIEWS.length = 0
  for (const { id, defaultRegion } of panes.values()) {
    IDE_SIDEBAR_PANE_ORDER.push(id)
    IDE_SHELL_VIEWS.push({ id, defaultRegion: defaultRegion ?? 'left' })
  }
  if (!notify) return
  runWithOwner(null, () => setPanesRevision(version => version + 1))
  for (const listener of [...registryListeners]) listener()
}
publishPanes(false)

/** Subscribes the calling reactive scope to sidebar pane registrations. */
export function trackSidebarPanes() {
  void panesRevision()
}

export function getSidebarPane(id: SidebarPaneId): SidebarPaneDef {
  const pane = panes.get(id)
  if (!pane) throw new Error(`Unknown sidebar: ${id}`)
  return pane
}

export function isSidebarPaneId(value: string): value is SidebarPaneId {
  return panes.has(value)
}

export function isExtensionSidebarPaneId(value: string): value is `extension.${string}` {
  return value.startsWith('extension.') && value.length > 'extension.'.length
}

export function canOpenSidebarPane(id: SidebarPaneId, hasProject: boolean): boolean {
  return hasProject && isSidebarPaneId(id)
}

/** Neutral metadata only; the native host owns extension rendering and lifetime. */
export function registerSidebarPane(pane: SidebarPaneDef): () => void {
  if (!isExtensionSidebarPaneId(pane.id) || isSidebarPaneId(pane.id))
    throw new Error(`Sidebar already registered or reserved: ${pane.id}`)
  panes.set(pane.id, pane)
  publishPanes()
  let retained = true
  return () => {
    if (!retained) return
    retained = false
    if (panes.get(pane.id) !== pane) return
    panes.delete(pane.id)
    publishPanes()
  }
}
export function onSidebarPanesChanged(listener: () => void): () => void {
  registryListeners.add(listener)
  return () => {
    registryListeners.delete(listener)
  }
}

export function sidebarBadges(dirtyCount: () => number, gitStatus: () => GitStatus | null) {
  const sources = { dirtyCount, gitStatus }
  return (id: SidebarPaneId) => panes.get(id)?.badge?.(sources) ?? 0
}
