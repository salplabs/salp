import { describe, expect, it } from 'vite-plus/test'
import { compositeFrame, frameToRgba } from './composite'
import { BLEND_MODES, blendPixel, packRgba } from './packedColor'
import type { Sprite } from './sprite'
import { applySpriteEdit, createSprite, type LayerProps } from './spriteEdits'
import { PixelEdit, TiledImage } from './tiledImage'
import { randomRgba } from './testImages'

const RED = packRgba(255, 0, 0)
const BLUE = packRgba(0, 0, 255)

function solid(width: number, height: number, color: number) {
  const image = new TiledImage(width, height)
  const edit = new PixelEdit(image)
  edit.fillRect(image.bounds(), color)
  edit.finish()
  return image
}

/** Red bottom layer, a blue layer above it with `props`. */
function twoLayers(props: LayerProps) {
  let sprite: Sprite = createSprite(40, 40, [solid(40, 40, RED)])
  sprite = applySpriteEdit(sprite, { kind: 'addLayer' })!
  const top = sprite.layers[1]!.id
  sprite = applySpriteEdit(sprite, {
    kind: 'setCel',
    layerId: top,
    frameId: 'f1',
    image: solid(40, 40, BLUE)
  })!
  return applySpriteEdit(sprite, { kind: 'updateLayer', layerId: top, props }) ?? sprite
}

describe('compositeFrame', () => {
  it('draws the top layer over the bottom one', () => {
    expect(compositeFrame(twoLayers({}), 'f1')[0]).toBe(BLUE)
  })

  it('applies layer opacity', () => {
    expect(compositeFrame(twoLayers({ opacity: 128 }), 'f1')[0]).toBe(packRgba(127, 0, 128, 255))
  })

  it('skips hidden layers unless asked', () => {
    const sprite = twoLayers({ visible: false })
    expect(compositeFrame(sprite, 'f1')[0]).toBe(RED)
    expect(compositeFrame(sprite, 'f1', { includeHidden: true })[0]).toBe(BLUE)
  })

  it('never draws reference layers into output by default', () => {
    const sprite = twoLayers({ kind: 'reference' })
    expect(compositeFrame(sprite, 'f1')[0]).toBe(RED)
    expect(compositeFrame(sprite, 'f1', { includeReference: true })[0]).toBe(BLUE)
  })

  it('composites a region into a reused buffer', () => {
    const sprite = twoLayers({ opacity: 0 })
    const out = new Uint32Array(4).fill(123)
    compositeFrame(sprite, 'f1', { rect: { x: 39, y: 39, width: 2, height: 2 }, out })
    expect(Array.from(out)).toEqual([RED, 0, 0, 0])
  })

  it('returns RGBA bytes', () => {
    expect(Array.from(frameToRgba(twoLayers({}), 'f1').subarray(0, 4))).toEqual([0, 0, 255, 255])
  })

  it.each(BLEND_MODES)('matches blendPixel pixel for pixel in %s mode', mode => {
    let sprite: Sprite = createSprite(70, 40, [TiledImage.fromRgba(70, 40, randomRgba(70, 40, 1))])
    sprite = applySpriteEdit(sprite, { kind: 'addLayer' })!
    const layerId = sprite.layers[1]!.id
    const top = TiledImage.fromRgba(70, 40, randomRgba(70, 40, 2))
    sprite = applySpriteEdit(sprite, { kind: 'setCel', layerId, frameId: 'f1', image: top })!
    sprite = applySpriteEdit(sprite, {
      kind: 'updateLayer',
      layerId,
      props: { opacity: 170, blend: mode }
    })!
    const bottom = sprite.cels.get('l1/f1')!.image
    const expected = new Uint32Array(70 * 40)
    for (let y = 0; y < 40; y++)
      for (let x = 0; x < 70; x++)
        expected[y * 70 + x] = blendPixel(bottom.get(x, y), top.get(x, y), 170, mode)
    expect(compositeFrame(sprite, 'f1')).toEqual(expected)
  })
})
