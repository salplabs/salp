import { describe, expect, it } from 'vitest'
import { FLOW_PANEL_DESCRIPTORS, flowPanelLayoutState } from './flowPanels'

describe('Flow panel layout', () => {
  it('uses the shared tab-panel contract without adding a canvas toolbar panel', () => {
    expect(FLOW_PANEL_DESCRIPTORS.map(panel => panel.id)).toEqual(['library', 'graph', 'inspector'])
    expect(FLOW_PANEL_DESCRIPTORS.find(panel => panel.id === 'inspector')?.placement).toBe('right')
    expect(FLOW_PANEL_DESCRIPTORS.find(panel => panel.id === 'graph')?.action).toBe(false)
    expect(FLOW_PANEL_DESCRIPTORS.find(panel => panel.id === 'library')?.location).toBe(
      'tab-action-bar'
    )
  })

  it('normalizes saved panel state for a new Flow tab', () => {
    const state = flowPanelLayoutState({ open: { library: false } })
    expect(state.open.library).toBe(false)
    expect(state.open.graph).toBe(true)
    expect(state.activeMobileTab).toBe('library')
  })
})
