import { createRoot, createSignal, flush } from '@solidjs/signals'
import { describe, expect, it } from 'vitest'
import { packRgba } from '@salplabs/editor-texture/sprite'
import { createStudioTgaView, storedTgaView } from './studioTgaView'

function setup(initial: string) {
  const [path, setPath] = createSignal(initial)
  const view = createRoot(() => createStudioTgaView({ path }))
  flush()
  return { view, setPath }
}

describe('studio TGA layer view', () => {
  it('starts on the normal layer for TGA textures and paints opaque there', () => {
    const { view } = setup('textures/entity/armor.tga')
    expect(view.mode()).toBe('normal')
    expect(view.opacityRange()).toEqual({ min: 100, max: 100 })
    expect(view.fit(packRgba(10, 20, 30, 40)) >>> 24).toBe(255)
    const shown = new Uint32Array([packRgba(1, 2, 3, 255), packRgba(1, 2, 3, 128)])
    view.filter()!(shown, { x: 0, y: 0, width: 2, height: 1 })
    expect(shown[0]! >>> 24).toBe(255)
    expect(shown[1]! >>> 24).toBe(0)
  })

  it('keeps colors partly transparent on the colorable mask', () => {
    const { view } = setup('textures/entity/armor.tga')
    expect(view.setMode('colorable')).toBe('colorable')
    flush()
    expect(view.opacityRange()).toEqual({ min: 1, max: 99 })
    expect(view.fit(packRgba(10, 20, 30, 255)) >>> 24).toBe(254)
    expect(view.fit(packRgba(10, 20, 30, 0)) >>> 24).toBe(1)
  })

  it('leaves texture-set maps alone, whose alpha is not a colorable mask', () => {
    const [path] = createSignal('textures/blocks/glow_crystal_mer.tga')
    const view = createRoot(() => createStudioTgaView({ path, inTextureSet: () => true }))
    flush()
    expect(view.mode()).toBeNull()
    expect(view.filter()).toBeNull()
  })

  it('does nothing for other textures', () => {
    const { view } = setup('textures/blocks/dirt.png')
    expect(view.mode()).toBeNull()
    expect(view.filter()).toBeNull()
    expect(view.setMode('colorable')).toBeNull()
    expect(view.fit(packRgba(10, 20, 30, 40)) >>> 24).toBe(40)
    expect(view.opacityRange()).toEqual({ min: 0, max: 100 })
  })

  it('writes the brush color as is on one layer and blends otherwise', () => {
    const { view } = setup('textures/entity/armor.tga')
    const blended = packRgba(90, 0, 90, 255)
    // Normal: an opaque brush replaces, whatever was hidden underneath.
    expect(view.paint(blended, packRgba(0, 0, 255, 255))).toBe(packRgba(0, 0, 255, 255))
    view.setMode('colorable')
    flush()
    // Colorable: half-strength blue stays blue at half strength, not mixed with the hidden pixel.
    expect(view.paint(blended, packRgba(0, 0, 255, 128))).toBe(packRgba(0, 0, 255, 128))
    view.setMode('all')
    flush()
    expect(view.paint(blended, packRgba(0, 0, 255, 128))).toBe(blended)
  })

  it('starts on the layer the tab showed last', () => {
    const view = createRoot(() =>
      createStudioTgaView({ path: () => 'a.tga', initial: 'colorable' })
    )
    flush()
    expect(view.mode()).toBe('colorable')
    expect(storedTgaView({ textureView: { tgaView: 'all' } })).toBe('all')
    expect(storedTgaView({ textureView: { tgaView: 'bogus' } })).toBeUndefined()
  })
})
