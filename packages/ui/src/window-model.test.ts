import { describe, expect, it } from 'vite-plus/test'
import { filterSidebarElements, firstSelectableId, type SidebarWindowElement } from './window-model'

const elements: SidebarWindowElement[] = [
  {
    type: 'category',
    id: 'appearance',
    label: 'Appearance',
    open: true,
    items: [
      { type: 'item', id: 'theme', label: 'Theme', icon: 'i-lucide-palette' },
      { type: 'item', id: 'font', label: 'Font size', icon: 'i-lucide-type' }
    ]
  },
  {
    type: 'item',
    id: 'about',
    label: 'About',
    icon: 'i-lucide-info'
  }
]

describe('filterSidebarElements', () => {
  it('returns all elements when query is empty', () => {
    expect(filterSidebarElements(elements, '')).toEqual(elements)
  })

  it('filters items and opens matching categories', () => {
    const closed = elements.map(item =>
      item.type === 'category' ? { ...item, open: false } : item
    )
    const filtered = filterSidebarElements(closed, 'theme')
    expect(filtered).toHaveLength(1)
    expect(filtered[0]).toMatchObject({ type: 'category', id: 'appearance', open: true })
    if (filtered[0]?.type === 'category') {
      expect(filtered[0].items.map(i => i.id)).toEqual(['theme'])
    }
  })
})

describe('firstSelectableId', () => {
  it('picks the first enabled item', () => {
    expect(firstSelectableId(elements)).toBe('theme')
  })
})
