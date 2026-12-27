import { describe, expect, it, vi } from 'vitest'
import {
  createSprite,
  packRgba,
  Selection,
  SpriteDocument,
  TiledImage
} from '@salpland/editor-texture/sprite'
import { createStudioImageCommands, NO_ADJUSTMENTS } from './studioImageCommands'

const GREY = packRgba(100, 100, 100)

function open(selection: Selection | null = null) {
  const pixels = new Uint32Array(40 * 40).fill(GREY)
  pixels[0] = 0
  const image = TiledImage.fromRgba(40, 40, new Uint8Array(pixels.buffer))
  const document = new SpriteDocument(createSprite(40, 40, [image]))
  const committed = vi.fn()
  const commands = createStudioImageCommands({
    document: () => document,
    layerId: () => 'l1',
    frameId: () => 'f1',
    selection: () => selection,
    setSelection: () => {},
    committed,
    preview: () => {}
  })
  return { image, document, committed, commands }
}

describe('color filter preview', () => {
  it('starts every preview from the original pixels and is one undo step', () => {
    const { image, document, committed, commands } = open(
      Selection.rect(40, 40, { x: 0, y: 0, width: 36, height: 40 })
    )
    expect(commands.beginAdjust()).toBe(true)
    commands.previewAdjust({ ...NO_ADJUSTMENTS, brightness: 90 })
    commands.previewAdjust({ ...NO_ADJUSTMENTS, brightness: 50 })
    expect(image.get(35, 35)).toBe(packRgba(227, 227, 227))
    expect(image.get(36, 35)).toBe(GREY)
    expect(image.get(0, 0)).toBe(0)
    commands.applyAdjust()
    expect(committed.mock.calls[0]![0]).not.toBeNull()
    document.undo()
    expect(image.get(35, 35)).toBe(GREY)
  })

  it('leaves empty tiles empty while previewing', () => {
    const { image, document, commands } = open()
    image.tiles[1] = null
    commands.beginAdjust()
    commands.previewAdjust({ ...NO_ADJUSTMENTS, brightness: 50 })
    expect(image.tiles[1]).toBeNull()
    expect(image.get(35, 35)).toBe(packRgba(227, 227, 227))
    commands.cancelAdjust()
    expect(document.canUndo).toBe(false)
  })

  it('changes nothing when the slider returns to zero', () => {
    const { document, committed, commands } = open()
    commands.beginAdjust()
    commands.previewAdjust({ ...NO_ADJUSTMENTS, hue: 40, saturation: 10 })
    commands.previewAdjust(NO_ADJUSTMENTS)
    commands.applyAdjust()
    expect(committed).toHaveBeenCalledWith(null)
    expect(document.canUndo).toBe(false)
  })
})
