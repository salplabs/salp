/** Framework-neutral navigation for window compositions and retained adapters. */

export type SidebarWindowHeaderConfig = {
  /** Small all-caps context label shown above the title. */
  eyebrow?: string
  /** Optional badge shown beside the eyebrow. */
  badge?: string
  /** Optional contextual metadata shown beside the eyebrow. */
  meta?: string
  /** Header icon. */
  icon?: string
  /** Utility classes for the icon tile. */
  iconClass?: string
  /** Utility classes for the header accent wash. */
  accentClass?: string
  /** Utility classes for the eyebrow dot. */
  dotClass?: string
}

export type SidebarWindowItem = {
  type: 'item'
  id: string
  label: string
  icon?: string
  /** Optional accent for the leading icon (pack-type color). */
  iconColor?: string
  disabled?: boolean
  disabledText?: string
  /** Free-text used by the sidebar search filter. */
  searchText?: string
  /** Short trailing count or note, such as the number of changed settings. */
  badge?: string | number
}

export type SidebarWindowCategory = {
  type: 'category'
  id: string
  label: string
  open?: boolean
  items: SidebarWindowItem[]
}

export type SidebarWindowElement = SidebarWindowItem | SidebarWindowCategory

export function filterSidebarElements(
  elements: readonly SidebarWindowElement[],
  query: string
): SidebarWindowElement[] {
  const q = query.trim().toLowerCase()
  if (!q) {
    return [...elements]
  }

  const out: SidebarWindowElement[] = []
  for (const element of elements) {
    if (element.type === 'item') {
      const hay = (element.searchText ?? `${element.label} ${element.id}`).toLowerCase()
      if (hay.includes(q)) {
        out.push(element)
      }
      continue
    }

    const items = element.items.filter(item => {
      const hay = (item.searchText ?? `${item.label} ${item.id}`).toLowerCase()
      return hay.includes(q)
    })
    if (items.length > 0 || element.label.toLowerCase().includes(q)) {
      out.push({
        ...element,
        open: true,
        items: items.length > 0 ? items : element.items
      })
    }
  }
  return out
}

export function firstSelectableId(elements: SidebarWindowElement[]): string | null {
  for (const element of elements) {
    if (element.type === 'item' && !element.disabled) {
      return element.id
    }
    if (element.type === 'category') {
      const item = element.items.find(entry => !entry.disabled)
      if (item) {
        return item.id
      }
    }
  }
  return null
}
