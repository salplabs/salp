import type { MenuItem } from '@salpland/ui'
import type { EditorMenuItem } from './contracts'
import { actionTone } from './actionTone'

/** Descriptors stay plain until the shared menu renders them in its icon owner. */
export function editorMenuItems(groups: readonly (readonly EditorMenuItem[])[]): MenuItem[][] {
  return groups.map(group =>
    group.map(item => ({
      ...item,
      iconName: item.icon,
      icon: undefined,
      tone: actionTone(item.tone),
      badgeTone: actionTone(item.badgeTone ?? item.tone),
      children: item.children ? editorMenuItems(item.children) : undefined
    }))
  )
}
