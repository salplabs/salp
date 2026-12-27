import type { MenuItem } from '@salpland/ui'
import type { ExplorerCommands, ExplorerMenuGroups } from './contracts'

export function parentPath(path: string) {
  const index = path.lastIndexOf('/')
  return index < 0 ? '' : path.slice(0, index)
}

export function menuItems(groups: ExplorerMenuGroups, commands: ExplorerCommands): MenuItem[][] {
  return groups.map(group =>
    group.map(item => ({
      id: item.id,
      label: item.label,
      description: item.description,
      disabled: item.disabled || item.type === 'label',
      checked: item.checked,
      shortcuts: item.kbds,
      danger: item.color === 'error' || item.color === 'danger',
      iconName: item.icon,
      quick: item.quick,
      children: item.children ? menuItems(item.children, commands) : undefined,
      onSelect: () => commands.runExplorerMenuItem(item.id)
    }))
  )
}

export function showRowMenu(event: MouseEvent) {
  event.preventDefault()
  event.stopPropagation()
  const target = event.currentTarget as HTMLElement
  const bounds = target.getBoundingClientRect()
  const row = target.closest<HTMLElement>('[data-sidebar-row]') ?? target
  row.dispatchEvent(
    new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      button: 2,
      clientX: bounds.left,
      clientY: bounds.bottom
    })
  )
}
