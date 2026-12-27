import { describe, expect, it } from 'vitest'
import {
  availableBottomPanels,
  resolveBottomPanelTab,
  type BottomPanelDescriptor
} from './bottomPanels'

const panels: BottomPanelDescriptor[] = [
  { id: 'compiler', label: 'Salp compiler' },
  { id: 'terminal', label: 'Terminal', available: false },
  { id: 'search', label: 'Search' }
]

describe('bottomPanels', () => {
  it('filters unavailable panels while preserving descriptor order', () => {
    expect(availableBottomPanels(panels).map(panel => panel.id)).toEqual(['compiler', 'search'])
  })

  it('falls back to the first available panel for an invalid selection', () => {
    expect(resolveBottomPanelTab(panels, 'terminal')).toBe('compiler')
    expect(resolveBottomPanelTab(panels, 'missing')).toBe('compiler')
    expect(resolveBottomPanelTab([], 'compiler')).toBeNull()
  })

  it('keeps a valid preferred panel selected', () => {
    expect(resolveBottomPanelTab(panels, 'search')).toBe('search')
  })
})
