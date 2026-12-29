import type { ShellRegionId } from '@salpland/ide-core/layout'
import {
  getSidebarPane,
  isSidebarPaneId,
  IDE_SIDEBAR_PANE_ORDER,
  type SidebarPaneId
} from './sidebarPanes'
import {
  actionIsAvailable,
  displayKeybindParts,
  resolveActionValue,
  resolveKeybind,
  trackKeybinds,
  type ActionContext,
  type IdeAction
} from './actions'

/**
 * One destination of the activity rail or the mobile navigation. It is made once; what changes is
 * read through its getters, so a change reaches only the button that shows it.
 */
export type IdeNavigationItem = {
  readonly id: string
  readonly label: string
  readonly icon?: string
  readonly disabled: boolean
  readonly active?: boolean
  /** Count shown on the activity-rail icon (unsaved files, changes…). */
  readonly badge?: number
  /** Keybinding hint shown in the tooltip. */
  readonly kbds?: readonly string[]
  /** Island the pane docks in; the rail groups items by region. */
  readonly region?: ShellRegionId
  /** Context-menu entry that moves the pane to the other island. */
  readonly move?: { label: string; icon: string; run: () => void }
  readonly onSelect: () => void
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
  run: (id: string) => void,
  own: {
    id?: string
    badge?: () => number | undefined
    region?: ShellRegionId
    move?: IdeNavigationItem['move']
  } = {}
): IdeNavigationItem {
  return {
    id: own.id ?? action.id,
    get label() {
      return resolveActionValue(action.title, '')
    },
    get icon() {
      return resolveActionValue(action.icon, undefined)
    },
    get disabled() {
      return !actionIsAvailable(action, context)
    },
    get active() {
      return action.control === 'toggle'
        ? resolveActionValue(action.pressed, false)
        : resolveActionValue(action.active, false)
    },
    get badge() {
      return own.badge?.() || undefined
    },
    get kbds() {
      trackKeybinds()
      const keybind = resolveKeybind(action)
      return keybind && displayKeybindParts(keybind)
    },
    region: own.region,
    move: own.move,
    onSelect: () => run(action.id)
  }
}

export function sidebarNavigationItems(options: {
  mobile: boolean
  context: ActionContext
  actions: IdeAction[]
  run: (id: string) => void
  badge?: (id: SidebarPaneId) => number | undefined
  /** Pane order per island; items follow it, left island first. */
  regions?: Record<ShellRegionId, readonly SidebarPaneId[]>
  /** Dock a pane in another island (adds a rail context menu). */
  move?: (id: SidebarPaneId, region: ShellRegionId) => void
}): IdeNavigationItem[] {
  const { mobile, regions, move, badge } = options
  const byPane = new Map(options.actions.map(action => [action.id.slice(5), action]))
  const item = (pane: SidebarPaneId, region: ShellRegionId): IdeNavigationItem[] => {
    const action = byPane.get(pane)
    if (!action || !isSidebarPaneId(pane)) return []
    if (mobile && getSidebarPane(pane).mobile === false) return []
    const other: ShellRegionId = region === 'left' ? 'right' : 'left'
    return [
      navigationActionItem(action, options.context, options.run, {
        id: pane,
        region,
        badge: badge && (() => badge(pane)),
        move:
          move && !mobile
            ? {
                label: other === 'right' ? 'Move to Right Sidebar' : 'Move to Left Sidebar',
                icon: other === 'right' ? 'i-lucide-panel-right' : 'i-lucide-panel-left',
                run: () => move(pane, other)
              }
            : undefined
      })
    ]
  }
  return regions
    ? [
        ...regions.left.flatMap(pane => item(pane, 'left')),
        ...regions.right.flatMap(pane => item(pane, 'right'))
      ]
    : IDE_SIDEBAR_PANE_ORDER.flatMap(pane => item(pane, 'left'))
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
  activePanel: () => string
  hasEditor: () => boolean
  select(id: MobileContentNavigation['id']): void
  content?: readonly MobileContentNavigation[]
}): IdeNavigationItem[] {
  const { activePanel, hasEditor, select, content = IDE_MOBILE_CONTENT_NAVIGATION } = options
  const item = (entry: MobileContentNavigation): IdeNavigationItem => ({
    id: entry.id,
    label: entry.label,
    icon: entry.icon,
    get disabled() {
      return !!entry.requiresEditor && !hasEditor()
    },
    get active() {
      return activePanel() === entry.id || (entry.id === 'library' && !hasEditor())
    },
    onSelect: () => {
      if (!entry.requiresEditor || hasEditor()) select(entry.id)
    }
  })
  return [
    ...content.filter(entry => entry.position === 'start').map(item),
    ...options.sidebars,
    ...content.filter(entry => entry.position !== 'start').map(item)
  ]
}
