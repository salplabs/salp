import { describe, expect, it, vi } from 'vite-plus/test'
import { packRgba } from './packedColor'
import { getCel } from './sprite'
import { SpriteDocument } from './spriteDocument'
import { applySpriteEdit, createSprite } from './spriteEdits'
import { spriteToStrip } from './flipbookStrip'
import { PixelEdit, TiledImage } from './tiledImage'
import {
  decodeLayerFile,
  encodeLayerFile,
  layerFilePathFor,
  spriteNeedsLayerFile,
  type LayerEncodings
} from './layerFile'
import { randomRgba } from './testImages'

function layered() {
  let sprite = createSprite(20, 20, [TiledImage.fromRgba(20, 20, randomRgba(20, 20, 1))])
  sprite = applySpriteEdit(sprite, { kind: 'addLayer', name: 'Highlights' })!
  const top = new TiledImage(20, 20)
  const edit = new PixelEdit(top)
  edit.fillRect({ x: 3, y: 3, width: 5, height: 5 }, packRgba(255, 255, 255, 180))
  edit.finish()
  const layerId = sprite.layers[1]!.id
  sprite = applySpriteEdit(sprite, { kind: 'setCel', layerId, frameId: 'f1', image: top })!
  sprite = applySpriteEdit(sprite, {
    kind: 'updateLayer',
    layerId,
    props: { opacity: 200, blend: 'screen' }
  })!
  sprite = applySpriteEdit(sprite, { kind: 'addFrame', copyFrom: 'f1', linked: true })!
  return sprite
}

describe('layer files', () => {
  it('round-trips layers, linked frames and layer settings', async () => {
    const sprite = layered()
    const source = await encodeLayerFile(sprite, 'RP/textures/blocks/x.png')
    const back = (await decodeLayerFile(source, spriteToStrip(sprite)))!
    expect(back.layers.map(layer => [layer.name, layer.opacity, layer.blend])).toEqual([
      ['Layer 1', 255, 'normal'],
      ['Highlights', 200, 'screen']
    ])
    expect(back.frames).toHaveLength(2)
    const top = back.layers[1]!.id
    expect(getCel(back, top, 'f2')!.image).toBe(getCel(back, top, 'f1')!.image)
    expect(spriteToStrip(back).rgba).toEqual(spriteToStrip(sprite).rgba)
  })

  it('requests a first layer file for linked frames but not independent copies', () => {
    const plain = createSprite(4, 4, [TiledImage.fromRgba(4, 4, randomRgba(4, 4))])
    const copy = (linked: boolean) =>
      applySpriteEdit(plain, { kind: 'addFrame', copyFrom: 'f1', linked })!
    expect(spriteNeedsLayerFile(copy(false))).toBe(false)
    expect(spriteNeedsLayerFile(copy(true))).toBe(true)
  })

  it('requests a first layer file when the only layer is locked', () => {
    const locked = applySpriteEdit(createSprite(4, 4), {
      kind: 'updateLayer',
      layerId: 'l1',
      props: { locked: true }
    })!
    expect(spriteNeedsLayerFile(locked)).toBe(true)
  })

  it('keeps linked frames editable together after the last pixel is erased', async () => {
    const sprite = layered()
    const edit = new PixelEdit(getCel(sprite, sprite.layers[1]!.id, 'f1')!.image)
    edit.fillRect({ x: 0, y: 0, width: 20, height: 20 }, 0)
    edit.finish()
    const source = await encodeLayerFile(sprite, 'x.png')
    const back = (await decodeLayerFile(source, spriteToStrip(sprite)))!
    const top = back.layers[1]!.id
    const doc = new SpriteDocument(back)
    const stroke = doc.begin('Brush')
    stroke.pixels(top, 'f1')!.set(0, 0, packRgba(255, 0, 0, 255))
    stroke.commit()
    expect(getCel(doc.sprite, top, 'f2')?.image).toBe(getCel(doc.sprite, top, 'f1')!.image)
  })

  it.each([
    null,
    { cels: {} },
    { cels: [['not base64!']] },
    { cels: [null, [null]] },
    { cels: [123] },
    { cels: [{ link: 1 }] }
  ])('ignores a malformed layer %j', async layer => {
    const sprite = createSprite(1, 1)
    const file = JSON.parse(await encodeLayerFile(sprite, 'x.png'))
    file.layers = [layer]
    await expect(decodeLayerFile(JSON.stringify(file), spriteToStrip(sprite))).resolves.toBeNull()
  })

  it('ignores malformed opacity without coercing an object to a number', async () => {
    const sprite = createSprite(1, 1)
    const file = JSON.parse(await encodeLayerFile(sprite, 'x.png'))
    file.layers[0].opacity = { toString: null }
    await expect(decodeLayerFile(JSON.stringify(file), spriteToStrip(sprite))).resolves.toBeNull()
  })

  it('loads tagged artwork when the flat texture has cleared transparent color', async () => {
    const image = TiledImage.fromRgba(1, 1, new Uint8Array([200, 10, 20, 0]))
    const sprite = applySpriteEdit(createSprite(1, 1, [image]), {
      kind: 'setTags',
      tags: [{ name: 'idle', from: 0, to: 0, direction: 'forward' }]
    })!
    const file = await encodeLayerFile(sprite, 'x.png')
    const back = await decodeLayerFile(file, { width: 1, height: 1, rgba: new Uint8Array(4) })
    expect(back?.tags).toEqual(sprite.tags)
  })

  it('drops malformed tag starts before inserting frames', async () => {
    const sprite = layered()
    const file = JSON.parse(await encodeLayerFile(sprite, 'x.png'))
    const tag = { name: 'idle', from: 0, to: 1, direction: 'forward' }
    file.tags = [tag, ...[{ toString: null }, -1, 0.5, 2].map(from => ({ ...tag, from }))]
    const back = (await decodeLayerFile(JSON.stringify(file), spriteToStrip(sprite)))!
    const added = applySpriteEdit(back, { kind: 'addFrame' })!
    expect(added.tags).toEqual([tag])
  })

  it('stores linked cels once', async () => {
    const source = await encodeLayerFile(layered(), 'x.png')
    expect(JSON.parse(source).layers[1].cels[1]).toEqual({ link: 0 })
  })

  it('ignores a layer file that no longer matches the texture', async () => {
    const sprite = layered()
    const source = await encodeLayerFile(sprite, 'x.png')
    const strip = spriteToStrip(sprite)
    strip.rgba[0] = (strip.rgba[0]! + 1) % 256
    expect(await decodeLayerFile(source, strip)).toBeNull()
    expect(await decodeLayerFile('not json', strip)).toBeNull()
    expect(await decodeLayerFile('{"format":"other"}', strip)).toBeNull()
  })

  it('keeps the file next to the project, outside the packs', () => {
    expect(layerFilePathFor('RP/textures/blocks/x.png')).toBe(
      'art/layers/RP/textures/blocks/x.png.layers'
    )
  })

  it('only asks for a file when a PNG cannot hold the sprite', () => {
    const plain = createSprite(4, 4)
    expect(spriteNeedsLayerFile(plain)).toBe(false)
    expect(spriteNeedsLayerFile(applySpriteEdit(plain, { kind: 'addLayer' })!)).toBe(true)
    expect(
      spriteNeedsLayerFile(
        applySpriteEdit(plain, { kind: 'updateLayer', layerId: 'l1', props: { opacity: 10 } })!
      )
    ).toBe(true)
  })

  it('encodes only the bands a stroke painted', async () => {
    const doc = new SpriteDocument(
      createSprite(40, 100, [TiledImage.fromRgba(40, 100, randomRgba(40, 100, 1))])
    )
    const layerId = doc.sprite.layers[0]!.id
    const image = getCel(doc.sprite, layerId, 'f1')!.image
    const encodings: LayerEncodings = new WeakMap()
    const encode = () => encodeLayerFile(doc.sprite, 'x.png', encodings)
    const read = vi.spyOn(image, 'readPixels')

    const first = await encode()
    expect(JSON.parse(first).layers[0].cels[0]).toHaveLength(4)
    expect(read).toHaveBeenCalledTimes(4)

    const gesture = doc.begin('Brush')
    gesture.pixels(layerId, 'f1')!.set(1, 40, packRgba(12, 34, 56, 255))
    // An open stroke is encoded as it shows, but never remembered.
    const live = await encode()
    expect(read).toHaveBeenCalledTimes(5)
    gesture.pixels(layerId, 'f1')!.set(2, 40, packRgba(12, 34, 56, 255))
    gesture.commit()

    read.mockClear()
    const second = await encode()
    expect(read.mock.calls.map(([rect]) => rect)).toEqual([{ x: 0, y: 32, width: 40, height: 32 }])
    expect(second).not.toBe(live)
    expect(second).toBe(await encodeLayerFile(doc.sprite, 'x.png'))
    expect(await decodeLayerFile(second, spriteToStrip(doc.sprite))).not.toBeNull()

    doc.undo()
    expect(await encode()).toBe(first)
  })

  it('starts from the bands of the file it loaded', async () => {
    const sprite = layered()
    const source = await encodeLayerFile(sprite, 'x.png')
    const encodings: LayerEncodings = new WeakMap()
    const back = (await decodeLayerFile(source, spriteToStrip(sprite), encodings))!
    const spies = [...back.cels.values()].map(cel => vi.spyOn(cel.image, 'readPixels'))
    expect(await encodeLayerFile(back, 'x.png', encodings)).toBe(source)
    for (const spy of spies) expect(spy).not.toHaveBeenCalled()
  })

  it('reads version 1 files, which hold a cel in one string', async () => {
    const rgba = new Uint8Array(randomRgba(40, 40, 1))
    const stream = new Blob([rgba]).stream().pipeThrough(new CompressionStream('deflate-raw'))
    const cel = btoa(
      String.fromCharCode(...new Uint8Array(await new Response(stream).arrayBuffer()))
    )
    const source = JSON.stringify({
      format: 'salp.texture.layers',
      version: 1,
      texture: 'x.png',
      width: 40,
      height: 40,
      frames: 2,
      layers: [{ name: 'Base', cels: [cel, { link: 0 }] }],
      tags: []
    })
    const strip = new Uint8Array(rgba.length * 2)
    strip.set(rgba)
    strip.set(rgba, rgba.length)
    const back = (await decodeLayerFile(source, { width: 40, height: 80, rgba: strip }))!
    expect(back.layers.map(layer => layer.name)).toEqual(['Base'])
    expect([...spriteToStrip(back).rgba]).toEqual([...strip])
  })

  it('ignores cels whose bands do not fit the image', async () => {
    const sprite = layered()
    const file = JSON.parse(await encodeLayerFile(sprite, 'x.png'))
    file.layers[0].cels[0].push(file.layers[0].cels[0][0])
    expect(await decodeLayerFile(JSON.stringify(file), spriteToStrip(sprite))).toBeNull()
  })
})
