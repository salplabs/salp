import { describe, expect, it } from 'vitest'
import { MODEL_PANEL_DESCRIPTORS } from '~/features/model/modelPanels'
import { PARTICLE_PANEL_DESCRIPTORS, particlePanelDescriptors } from './particlePanels'

const panel = (id: string) => PARTICLE_PANEL_DESCRIPTORS.find(entry => entry.id === id)!
const model = (id: string) => MODEL_PANEL_DESCRIPTORS.find(entry => entry.id === id)!

describe('particle panel layout', () => {
  it('puts the Recipe and Timeline where Model Studio has its Inspector and dock', () => {
    const box = ({
      placement,
      defaultSize,
      minSize,
      maxSize
    }: (typeof MODEL_PANEL_DESCRIPTORS)[0]) => ({
      placement,
      defaultSize,
      minSize,
      maxSize
    })
    expect(box(panel('parts'))).toEqual(box(model('parts')))
    expect(box(panel('recipe'))).toEqual(box(model('inspector')))
    expect(box(panel('timeline'))).toEqual(box(model('dock')))
  })

  it('keeps the left empty until the effect starts others', () => {
    const ids = (linked: boolean) => particlePanelDescriptors(linked).map(entry => entry.id)
    expect(ids(false)).toEqual(['preview', 'recipe', 'timeline'])
    expect(ids(true)).toContain('parts')
  })

  it('opens both from the start: the effect is always selected and always has time', () => {
    expect(panel('recipe').defaultOpen).toBe(true)
    expect(panel('timeline').defaultOpen).toBe(true)
    // Phones open on the stage.
    expect(panel('preview').mobileOrder).toBe(0)
  })
})
