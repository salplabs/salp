import type { MenuItem } from '@salpland/ui'
import type { IdeMenuSections } from '~/utils/contextMenu'
import { actionTone } from '../editor/actionTone'

/** Menu sections as the UI shows them. An item is known by its action, or else by its place. */
export function menuGroups(sections: IdeMenuSections, path = ''): MenuItem[][] {
  return sections.map((section, sectionIndex) =>
    section.map((item, index) => {
      const id = item.actionId ?? `${path}${sectionIndex}:${index}`
      return {
        id,
        label: item.label ?? '',
        description: item.description,
        disabled: !!item.disabled,
        checked: item.checked,
        quick: item.quick,
        shortcuts: item.kbds,
        iconName: item.icon,
        tone: actionTone(item.color),
        badge: item.badge,
        badgeTone: actionTone(item.badgeColor ?? item.color),
        children: item.children && menuGroups(item.children, `${id}:`),
        onSelect: item.onSelect
      }
    })
  )
}
