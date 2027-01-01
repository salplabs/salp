import { describe, expect, it } from 'vite-plus/test'
import { computeFlipbookLayout } from '../flipbook'
import {
  spriteStripRegions,
  writeStripRegion,
  spriteFromTexture,
  spriteToStrip
} from './flipbookStrip'
import { packRgba } from './packedColor'
import { SpriteDocument } from './spriteDocument'
import { applySpriteEdit, createSprite } from './spriteEdits'
import { TiledImage } from './tiledImage'
import { randomRgba } from './testImages'

const entry = { flipbook_texture: 'textures/blocks/lava' }

describe('flipbook strips', () => {
  it('splits a strip into square frames and writes it back byte for byte', () => {
    const rgba = randomRgba(16, 16 * 20, 5)
    const sprite = spriteFromTexture(16, 320, rgba, computeFlipbookLayout(16, 320, entry))
    expect([sprite.width, sprite.height, sprite.frames.length]).toEqual([16, 16, 20])
    const strip = spriteToStrip(sprite)
    expect([strip.width, strip.height]).toEqual([16, 320])
    expect(strip.rgba).toEqual(rgba)
  })

  it('keeps a strip with a remainder as one frame so nothing is dropped', () => {
    const rgba = randomRgba(16, 40, 6)
    const sprite = spriteFromTexture(16, 40, rgba, computeFlipbookLayout(16, 40, entry))
    expect(sprite.frames).toHaveLength(1)
    expect(spriteToStrip(sprite).rgba).toEqual(rgba)
  })

  it('keeps the RGB under transparent pixels in an untouched texture', () => {
    const bytes = new Uint8ClampedArray([200, 10, 20, 0])
    expect(spriteToStrip(spriteFromTexture(1, 1, bytes)).rgba).toEqual(bytes)
  })

  it('treats a plain texture as one frame', () => {
    const rgba = randomRgba(33, 17, 7)
    expect(spriteToStrip(spriteFromTexture(33, 17, rgba)).rgba).toEqual(rgba)
  })

  it('writes added frames as new slots', () => {
    const sprite = spriteFromTexture(
      8,
      16,
      randomRgba(8, 16, 8),
      computeFlipbookLayout(8, 16, entry)
    )
    const added = applySpriteEdit(sprite, { kind: 'addFrame', copyFrom: 'f1' })!
    const strip = spriteToStrip(added)
    expect(strip.height).toBe(24)
    expect(strip.rgba.subarray(16 * 8 * 4)).toEqual(strip.rgba.subarray(0, 8 * 8 * 4))
  })

  it('incrementally patches multi-layer and linked-frame strips byte for byte', () => {
    let sprite = createSprite(24, 24, [TiledImage.fromRgba(24, 24, randomRgba(24, 24, 10))])
    sprite = applySpriteEdit(sprite, { kind: 'addLayer', name: 'Overlay' })!
    const topId = sprite.layers[1]!.id
    sprite = applySpriteEdit(sprite, {
      kind: 'setCel',
      layerId: topId,
      frameId: 'f1',
      image: TiledImage.fromRgba(24, 24, randomRgba(24, 24, 11))
    })!
    sprite = applySpriteEdit(sprite, {
      kind: 'updateLayer',
      layerId: topId,
      props: { opacity: 160, blend: 'multiply' }
    })!
    sprite = applySpriteEdit(sprite, { kind: 'addFrame', copyFrom: 'f1', linked: true })!
    const doc = new SpriteDocument(sprite)
    const beforeStrip = spriteToStrip(doc.sprite)

    const gesture = doc.begin('Brush')
    const edit = gesture.pixels(topId, 'f1')!
    edit.fillRect({ x: 5, y: 7, width: 4, height: 3 }, packRgba(250, 40, 10, 200))
    const change = gesture.commit()!

    const regions = spriteStripRegions(doc.sprite, change)
    expect(regions.map(region => region.rect)).toEqual([
      { x: 5, y: 7, width: 4, height: 3 },
      { x: 5, y: 31, width: 4, height: 3 }
    ])
    const pixels = new Uint32Array(beforeStrip.rgba.buffer)
    for (const { rect, pixels: patch } of regions)
      writeStripRegion(pixels, beforeStrip.width, rect, patch)
    expect(beforeStrip.rgba).toEqual(spriteToStrip(doc.sprite).rgba)
  })

  it('keeps hidden edits out of the strip and flags structural edits for a full composite', () => {
    let sprite = createSprite(12, 12, [TiledImage.fromRgba(12, 12, randomRgba(12, 12, 12))])
    sprite = applySpriteEdit(sprite, { kind: 'addLayer', name: 'Hidden' })!
    const hiddenId = sprite.layers[1]!.id
    sprite = applySpriteEdit(sprite, {
      kind: 'setCel',
      layerId: hiddenId,
      frameId: 'f1',
      image: new TiledImage(12, 12)
    })!
    sprite = applySpriteEdit(sprite, {
      kind: 'updateLayer',
      layerId: hiddenId,
      props: { visible: false }
    })!
    const doc = new SpriteDocument(sprite)
    const beforeStrip = spriteToStrip(doc.sprite)

    const gesture = doc.begin('Hidden stroke')
    gesture.pixels(hiddenId, 'f1')!.set(2, 3, packRgba(10, 20, 30, 255))
    const hiddenChange = gesture.commit()!
    expect(spriteStripRegions(doc.sprite, hiddenChange)).toEqual([])
    expect(spriteToStrip(doc.sprite).rgba).toEqual(beforeStrip.rgba)

    const structural = doc.apply({ kind: 'addLayer', name: 'Extra' })!
    expect(structural.structure).toBeTruthy()
  })
})
