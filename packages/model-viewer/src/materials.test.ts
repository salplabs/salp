import { describe, expect, it } from 'vite-plus/test'
import { MaterialCatalog, NAMED_MATERIALS, type MaterialFacts } from './materials'

const material = (name: string, facts: Partial<MaterialFacts> = {}): MaterialFacts => ({
  name,
  unknownParent: null,
  looks: [],
  ...facts
})

describe('material catalog', () => {
  it('reads how a resolved material draws from its looks', () => {
    const catalog = new MaterialCatalog([
      material('plain'),
      material('cut', { looks: ['cutout', 'glows', 'doubleSided'] }),
      material('glass', { looks: ['cutout', 'blended'] }),
      material('glow', { looks: ['blended', 'additive'] }),
      // Without blending, how it blends does nothing.
      material('unblended', { looks: ['additive'] }),
      material('masked', { looks: ['layered', 'colorMask', 'glint'] })
    ])
    expect(catalog.traits('plain')).toEqual({
      blend: 'opaque',
      doubleSided: false,
      emissive: false,
      colorMask: false,
      layered: false,
      glint: false,
      uvAnim: false
    })
    expect(catalog.traits('Cut')).toMatchObject({
      blend: 'cutout',
      emissive: true,
      doubleSided: true
    })
    expect(catalog.traits('glass').blend).toBe('blend')
    expect(catalog.traits('glow').blend).toBe('additive')
    expect(catalog.traits('unblended').blend).toBe('opaque')
    expect(catalog.traits('masked')).toMatchObject({ layered: true, colorMask: true, glint: true })
  })

  it('guesses from the name what it has no definition of', () => {
    expect(NAMED_MATERIALS.traits('my_mob_alphablend').blend).toBe('blend')
    expect(NAMED_MATERIALS.traits('pig').blend).toBe('cutout')
    expect(NAMED_MATERIALS.traits('entity').doubleSided).toBe(false)
    expect(NAMED_MATERIALS.traits('Armor_Leather').colorMask).toBe(true)
    // Only the parent is unknown: its guess, and what the material adds.
    const catalog = new MaterialCatalog([
      material('mine', { unknownParent: 'new_alphablend', looks: ['glows'] })
    ])
    expect(catalog.traits('mine')).toMatchObject({ blend: 'blend', emissive: true })
  })
})
