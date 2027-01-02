import type { ShellRegionId } from '@salplabs/ide-core/layout'
import {
  getSidebarPane,
  isSidebarPaneId,
  IDE_SIDEBAR_PANE_ORDER,
  trackSidebarPanes,
  type SidebarPaneId
} from './sidebar/sidebarPanes'
import {
  actionIsAvailable,
  resolveActionValue,
  type ActionContext,
  type AppAction
} from './actions/actions'
import { displayKeybindParts, resolveKeybind, trackKeybinds } from './actions/keybinds'

/**
 * One destination of the activity rail or the mobile navigation. It is made once; what changes is
 * read through its getters, so a change reaches only the button that shows it.
 */
export type NavigationItem = {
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

type SidebarActions = {
  toggle: (id: SidebarPaneId) => void
  isActive: (id: SidebarPaneId) => boolean
}
function sidebarAction(id: SidebarPaneId, options: SidebarActions) {
  const pane = getSidebarPane(id)
  return {
    id: `work.${id}`,
    title: pane.label,
    icon: pane.icon,
    defaultKeybind: pane.keybind,
    category: 'View',
    menuGroup: 'View',
    menuSection: 'Panels',
    when: ctx => ctx.hasProject,
    control: 'toggle',
    pressed: () => options.isActive(id),
    run: () => options.toggle(id)
  } satisfies AppAction
}

export function sidebarActions(options: SidebarActions) {
  trackSidebarPanes()
  return IDE_SIDEBAR_PANE_ORDER.map(id => sidebarAction(id, options))
}

export function navigationActionItem(
  action: AppAction,
  context: ActionContext,
  onSelect: () => void,
  own: {
    id?: string
    badge?: () => number | undefined
    region?: ShellRegionId
    move?: NavigationItem['move']
  } = {}
): NavigationItem {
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
    onSelect
  }
}

export function sidebarNavigationItems(options: {
  mobile: boolean
  context: ActionContext
  actions: SidebarActions
  badge?: (id: SidebarPaneId) => number | undefined
  /** Pane order per island; items follow it, left island first. */
  regions?: Record<ShellRegionId, readonly SidebarPaneId[]>
  /** Dock a pane in another island (adds a rail context menu). */
  move?: (id: SidebarPaneId, region: ShellRegionId) => void
}): NavigationItem[] {
  const { mobile, regions, move, badge } = options
  const item = (pane: SidebarPaneId, region: ShellRegionId): NavigationItem[] => {
    if (!isSidebarPaneId(pane)) return []
    if (mobile && getSidebarPane(pane).mobile === false) return []
    const other: ShellRegionId = region === 'left' ? 'right' : 'left'
    const action = sidebarAction(pane, options.actions)
    return [
      navigationActionItem(action, options.context, action.run, {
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
  if (!regions) trackSidebarPanes()
  return regions
    ? [
        ...regions.left.flatMap(pane => item(pane, 'left')),
        ...regions.right.flatMap(pane => item(pane, 'right'))
      ]
    : IDE_SIDEBAR_PANE_ORDER.flatMap(pane => item(pane, 'left'))
}

export function contentNavigation(options: {
  activePanel: () => string
  hasEditor: () => boolean
  select(id: 'library' | 'editor' | 'build'): void
}) {
  const { activePanel, hasEditor, select } = options
  const destination = (id: 'editor' | 'build', label: string, icon: string): NavigationItem => ({
    id,
    label,
    icon,
    get disabled() {
      return !hasEditor()
    },
    get active() {
      return activePanel() === id
    },
    onSelect() {
      if (hasEditor()) select(id)
    }
  })
  const library: NavigationItem = {
    id: 'library',
    label: 'Library',
    icon: 'i-lucide-library',
    disabled: false,
    get active() {
      return activePanel() === 'library' || !hasEditor()
    },
    onSelect: () => select('library')
  }
  return {
    library,
    editor: destination('editor', 'Editor', 'i-lucide-file-code'),
    output: destination('build', 'Output', 'i-lucide-panel-bottom')
  }
}
