import type { MenuItem } from '@salpland/ui'
import type { WorkbenchMenuItem } from '../runtime/host'
import { actionTone } from '../editor/actionTone'

export function menuGroups(sections: WorkbenchMenuItem[][]): MenuItem[][] {
  return sections.map(section =>
    section.map(item => ({
      id: item.id,
      label: item.label,
      description: item.description,
      disabled: item.disabled,
      checked: item.checked,
      shortcuts: item.kbds,
      iconName: item.icon,
      tone: actionTone(item.tone),
      badge: item.badge,
      badgeTone: actionTone(item.badgeTone ?? item.tone),
      children: item.children ? menuGroups(item.children) : undefined
    }))
  )
}
