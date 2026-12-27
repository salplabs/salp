import { describe, expect, it } from 'vitest'
import { MODEL_PANEL_DESCRIPTORS } from './modelPanels'

describe('model panel layout', () => {
  it('keeps the inspector closed until something is selected', () => {
    expect(MODEL_PANEL_DESCRIPTORS.find(panel => panel.id === 'inspector')?.defaultOpen).toBe(false)
    // Timeline stays closed off motion/behaviour; Parts stays available.
    expect(MODEL_PANEL_DESCRIPTORS.find(panel => panel.id === 'dock')?.defaultOpen).toBe(false)
    expect(MODEL_PANEL_DESCRIPTORS.find(panel => panel.id === 'parts')?.defaultOpen).toBeUndefined()
  })
})
