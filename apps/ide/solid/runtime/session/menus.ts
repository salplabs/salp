import { IDE_SIDEBAR_PANES } from '~/utils/sidebarPanes'
import type { IdeNavigationItem } from '~/utils/ideNavigation'
import type { IdeMenuItem } from '~/utils/contextMenu'
import type { WorkbenchNavigationItem, WorkbenchMenuItem } from '../host'

export function createSessionMenus() {
  const actions = {
    navigation: new Map<string, () => void>(),
    menu: new Map<string, () => void | Promise<void>>()
  }
  function navigation(
    items: readonly IdeNavigationItem[],
    group: string
  ): WorkbenchNavigationItem[] {
    return items.map((item, index) => {
      const id = `${group}:${index}`
      if (!item.disabled) actions.navigation.set(id, item.onSelect)
      const paneId =
        item.paneId ?? Object.values(IDE_SIDEBAR_PANES).find(pane => pane.label === item.label)?.id
      return {
        id,
        label: item.label,
        icon: item.icon,
        disabled: item.disabled,
        active: !!item.active,
        badge: item.badge,
        kbds: [...(item.kbds ?? [])],
        region: item.region,
        paneId,
        menu: item.menu ? menuItems(item.menu, `${id}:context`) : undefined
      }
    })
  }

  function menuItems(sections: IdeMenuItem[][], path: string): WorkbenchMenuItem[][] {
    return sections.map((section, sectionIndex) =>
      section.map((item, index) => {
        const id = `${path}:${sectionIndex}:${index}`
        if (item.onSelect && !item.disabled) actions.menu.set(id, item.onSelect)
        return {
          id,
          ...(item.actionId ? { actionId: item.actionId } : {}),
          label: item.label ?? '',
          description: item.description,
          icon: item.icon,
          disabled: !!item.disabled,
          checked: item.checked,
          tone: item.color,
          badge: item.badge,
          badgeTone: item.badgeColor,
          kbds: [...(item.kbds ?? [])],
          children: item.children ? menuItems(item.children, id) : undefined
        }
      })
    )
  }

  return { actions, navigation, menuItems }
}
