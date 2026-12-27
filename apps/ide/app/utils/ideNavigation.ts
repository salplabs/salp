import type { ShellRegionId } from '@salpland/ide-core/layout'
import {
  getSidebarPane,
  isSidebarPaneId,
  IDE_SIDEBAR_PANE_ORDER,
  type SidebarPaneId
} from './sidebarPanes'
import { displayKeybindParts, resolveAction, type ActionContext, type IdeAction } from './actions'

export type IdeNavigationItem = {
  label: string
  icon?: string
  disabled: boolean
  active?: boolean
  /** Count shown on the activity-rail icon (unsaved files, changes…). */
  badge?: number
  /** Keybinding hint shown in the tooltip. */
  kbds?: string[]
  /** Island the pane docks in; the rail groups items by region. */
  region?: ShellRegionId
  /** Stable contribution identity; labels may be shared by different extensions. */
  paneId?: SidebarPaneId
  /** Context-menu sections (e.g. moving the pane to the other island). */
  menu?: { label: string; icon: string; onSelect: () => void }[][]
  onSelect: () => void
}

export function sidebarActions(options: {
  toggle: (id: SidebarPaneId) => void
  isActive: (id: SidebarPaneId) => boolean
}): IdeAction[] {
  return IDE_SIDEBAR_PANE_ORDER.map(id => ({
    id: `work.${id}`,
    title: getSidebarPane(id).label,
    icon: getSidebarPane(id).icon,
    defaultKeybind: getSidebarPane(id).keybind,
    category: 'View',
    menuGroup: 'View',
    menuSection: 'Panels',
    when: ctx => ctx.hasProject,
    control: 'toggle',
    pressed: () => options.isActive(id),
    run: () => options.toggle(id)
  }))
}

export function navigationActionItem(
  action: IdeAction,
  context: ActionContext,
  run: (id: string) => void
): IdeNavigationItem {
  const resolved = resolveAction(action, context)
  return {
    label: resolved.title,
    icon: resolved.icon,
    disabled: resolved.disabled,
    active: resolved.pressed ?? resolved.active,
    kbds: resolved.keybind ? displayKeybindParts(resolved.keybind) : undefined,
    onSelect: () => run(action.id)
  }
}

export function sidebarNavigationItems(options: {
  mobile: boolean
  context: ActionContext
  actions: IdeAction[]
  run: (id: string) => void
  badges?: Partial<Record<SidebarPaneId, number>>
  /** Pane order per island; items follow it, left island first. */
  regions?: Record<ShellRegionId, readonly SidebarPaneId[]>
  /** Dock a pane in another island (adds a rail context menu). */
  move?: (id: SidebarPaneId, region: ShellRegionId) => void
}): IdeNavigationItem[] {
  const paneOf = (action: IdeAction) => action.id.slice(5) as SidebarPaneId
  const regionOf = (pane: SidebarPaneId): ShellRegionId =>
    options.regions?.right.includes(pane) ? 'right' : 'left'
  const order = options.regions
    ? [...options.regions.left, ...options.regions.right]
    : IDE_SIDEBAR_PANE_ORDER
  return options.actions
    .filter(
      action =>
        isSidebarPaneId(paneOf(action)) &&
        (!options.mobile || getSidebarPane(paneOf(action)).mobile !== false)
    )
    .sort((a, b) => order.indexOf(paneOf(a)) - order.indexOf(paneOf(b)))
    .map(action => {
      const pane = paneOf(action)
      const region = regionOf(pane)
      const other: ShellRegionId = region === 'left' ? 'right' : 'left'
      return {
        ...navigationActionItem(action, options.context, options.run),
        paneId: pane,
        badge: options.badges?.[pane] || undefined,
        region,
        menu:
          options.move && !options.mobile
            ? [
                [
                  {
                    label: other === 'right' ? 'Move to Right Sidebar' : 'Move to Left Sidebar',
                    icon: other === 'right' ? 'i-lucide-panel-right' : 'i-lucide-panel-left',
                    onSelect: () => options.move!(pane, other)
                  }
                ]
              ]
            : undefined
      }
    })
}

type MobileContentNavigation = {
  id: 'library' | 'editor' | 'build'
  label: string
  icon: string
  requiresEditor?: boolean
  position?: 'start' | 'end'
}
export const IDE_MOBILE_CONTENT_NAVIGATION: readonly MobileContentNavigation[] = [
  { id: 'library', label: 'Library', icon: 'i-lucide-library', position: 'start' },
  { id: 'editor', label: 'Editor', icon: 'i-lucide-file-code', requiresEditor: true },
  { id: 'build', label: 'Output', icon: 'i-lucide-panel-bottom', requiresEditor: true }
]

/** Mobile content is controlled navigation, including Output; desktop panel toggles are independent. */
export function mobileNavigationItems(options: {
  sidebars: readonly IdeNavigationItem[]
  activePanel: string
  hasEditor: boolean
  select(id: MobileContentNavigation['id']): void
  content?: readonly MobileContentNavigation[]
}): IdeNavigationItem[] {
  const content = options.content ?? IDE_MOBILE_CONTENT_NAVIGATION
  const item = (entry: MobileContentNavigation): IdeNavigationItem => ({
    label: entry.label,
    icon: entry.icon,
    disabled: !!entry.requiresEditor && !options.hasEditor,
    active: options.activePanel === entry.id || (entry.id === 'library' && !options.hasEditor),
    onSelect: () => {
      if (!entry.requiresEditor || options.hasEditor) options.select(entry.id)
    }
  })
  return [
    ...content.filter(entry => entry.position === 'start').map(item),
    ...options.sidebars,
    ...content.filter(entry => entry.position !== 'start').map(item)
  ]
}
