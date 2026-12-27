import { describe, expect, it } from 'vite-plus/test'
import { compositeFrame } from './composite'
import { packRgba } from './packedColor'
import { getCel, type Sprite } from './sprite'
import { applySpriteEdit, createSprite, type SpriteEdit } from './spriteEdits'
import { PixelEdit, TiledImage } from './tiledImage'
import { randomRgba } from './testImages'

const RED = packRgba(255, 0, 0)

function apply(sprite: Sprite, ...edits: SpriteEdit[]): Sprite {
  return edits.reduce((current, edit) => {
    const next = applySpriteEdit(current, edit)
    if (!next) throw new Error(`${edit.kind} was refused`)
    return next
  }, sprite)
}

function paint(image: TiledImage, x: number, y: number, color: number) {
  const edit = new PixelEdit(image)
  edit.set(x, y, color)
  edit.finish()
}

describe('createSprite', () => {
  it('starts with one layer and one empty frame', () => {
    const sprite = createSprite(16, 16)
    expect(sprite.layers.map(layer => layer.name)).toEqual(['Layer 1'])
    expect(sprite.frames).toHaveLength(1)
    expect(sprite.cels.size).toBe(0)
  })

  it('rejects frames of the wrong size', () => {
    expect(() => createSprite(16, 16, [new TiledImage(16, 32)])).toThrow(RangeError)
  })
})

describe('layer edits', () => {
  it('adds layers with fresh ids and unique names', () => {
    const sprite = apply(createSprite(8, 8), { kind: 'addLayer' }, { kind: 'addLayer', index: 0 })
    expect(sprite.layers.map(layer => layer.name)).toEqual(['Layer 3', 'Layer 1', 'Layer 2'])
    expect(new Set(sprite.layers.map(layer => layer.id)).size).toBe(3)
  })

  it('removes a layer with its cels but never the last one', () => {
    const base = createSprite(8, 8, [new TiledImage(8, 8)])
    expect(applySpriteEdit(base, { kind: 'removeLayer', layerId: 'l1' })).toBeNull()
    const sprite = apply(base, { kind: 'addLayer' }, { kind: 'removeLayer', layerId: 'l1' })
    expect(sprite.layers).toHaveLength(1)
    expect(sprite.cels.size).toBe(0)
  })

  it('moves layers and refuses no-op moves', () => {
    const sprite = apply(createSprite(8, 8), { kind: 'addLayer' }, { kind: 'addLayer' })
    const ids = sprite.layers.map(layer => layer.id)
    const moved = apply(sprite, { kind: 'moveLayer', layerId: ids[0]!, index: 99 })
    expect(moved.layers.map(layer => layer.id)).toEqual([ids[1], ids[2], ids[0]])
    expect(applySpriteEdit(moved, { kind: 'moveLayer', layerId: ids[0]!, index: 2 })).toBeNull()
  })

  it('updates layer properties, clamping opacity and refusing blank names', () => {
    const sprite = apply(createSprite(8, 8), {
      kind: 'updateLayer',
      layerId: 'l1',
      props: { opacity: 300, blend: 'multiply', visible: false }
    })
    expect(sprite.layers[0]).toMatchObject({ opacity: 255, blend: 'multiply', visible: false })
    expect(
      applySpriteEdit(sprite, { kind: 'updateLayer', layerId: 'l1', props: { name: '  ' } })
    ).toBeNull()
    expect(
      applySpriteEdit(sprite, { kind: 'updateLayer', layerId: 'l1', props: { visible: false } })
    ).toBeNull()
  })

  it('duplicates a layer whose pixels then change independently', () => {
    const image = TiledImage.fromRgba(8, 8, randomRgba(8, 8, 2))
    const sprite = apply(createSprite(8, 8, [image]), { kind: 'duplicateLayer', layerId: 'l1' })
    const copy = sprite.layers[1]!
    expect(copy.name).toBe('Layer 1 copy')
    const copied = getCel(sprite, copy.id, 'f1')!.image
    expect(copied.tiles[0]).toBe(image.tiles[0])
    paint(copied, 0, 0, RED)
    expect(image.get(0, 0)).not.toBe(RED)
  })

  it.each([0, 1, 128, 255])('checks destination opacity %i before merging down', opacity => {
    const image = TiledImage.fromRgba(4, 4, randomRgba(4, 4))
    const both = apply(createSprite(4, 4, [image]), { kind: 'duplicateLayer', layerId: 'l1' })
    const sprite =
      applySpriteEdit(both, { kind: 'updateLayer', layerId: 'l1', props: { opacity } }) ?? both
    const merged = applySpriteEdit(sprite, { kind: 'mergeDown', layerId: sprite.layers[1]!.id })
    if (!opacity) expect(merged).toBeNull()
    else expect(merged?.layers[0]?.opacity).toBe(opacity)
  })

  it('merges down into what the two layers looked like', () => {
    const bottom = TiledImage.fromRgba(20, 20, randomRgba(20, 20, 3))
    let sprite = apply(createSprite(20, 20, [bottom]), { kind: 'addLayer' })
    const top = new TiledImage(20, 20)
    const edit = new PixelEdit(top)
    edit.fillRect({ x: 5, y: 5, width: 10, height: 10 }, packRgba(0, 255, 0, 200))
    edit.finish()
    sprite = apply(
      sprite,
      { kind: 'setCel', layerId: sprite.layers[1]!.id, frameId: 'f1', image: top },
      {
        kind: 'updateLayer',
        layerId: sprite.layers[1]!.id,
        props: { opacity: 128, blend: 'screen' }
      }
    )
    const expected = compositeFrame(sprite, 'f1')
    const merged = apply(sprite, { kind: 'mergeDown', layerId: sprite.layers[1]!.id })
    expect(merged.layers).toHaveLength(1)
    expect(compositeFrame(merged, 'f1')).toEqual(expected)
    expect(applySpriteEdit(merged, { kind: 'mergeDown', layerId: 'l1' })).toBeNull()
  })

  it.each([0, 1])('refuses Merge down when layer %i is hidden', index => {
    const image = TiledImage.fromRgba(4, 4, randomRgba(4, 4))
    const sprite = apply(createSprite(4, 4, [image]), { kind: 'duplicateLayer', layerId: 'l1' })
    const hidden = apply(sprite, {
      kind: 'updateLayer',
      layerId: sprite.layers[index]!.id,
      props: { visible: false }
    })
    expect(applySpriteEdit(hidden, { kind: 'mergeDown', layerId: sprite.layers[1]!.id })).toBeNull()
  })
})

describe('frame edits', () => {
  it('adds empty, copied and linked frames', () => {
    const image = TiledImage.fromRgba(8, 8, randomRgba(8, 8, 4))
    const sprite = apply(
      createSprite(8, 8, [image]),
      { kind: 'addFrame' },
      { kind: 'addFrame', copyFrom: 'f1' },
      { kind: 'addFrame', copyFrom: 'f1', linked: true }
    )
    const [, empty, copied, linked] = sprite.frames
    expect(getCel(sprite, 'l1', empty!.id)).toBeUndefined()
    expect(getCel(sprite, 'l1', copied!.id)!.image).not.toBe(image)
    expect(getCel(sprite, 'l1', copied!.id)!.image.equals(image)).toBe(true)
    expect(getCel(sprite, 'l1', linked!.id)!.image).toBe(image)
  })

  it('unlinks a linked cel and refuses an unlinked one', () => {
    const image = new TiledImage(8, 8)
    const sprite = apply(createSprite(8, 8, [image]), {
      kind: 'addFrame',
      copyFrom: 'f1',
      linked: true
    })
    const second = sprite.frames[1]!.id
    const unlinked = apply(sprite, { kind: 'unlinkCel', layerId: 'l1', frameId: second })
    expect(getCel(unlinked, 'l1', second)!.image).not.toBe(image)
    expect(
      applySpriteEdit(unlinked, { kind: 'unlinkCel', layerId: 'l1', frameId: second })
    ).toBeNull()
  })

  it('keeps tags on their frames when frames are added or removed', () => {
    let sprite = apply(
      createSprite(8, 8),
      { kind: 'addFrame' },
      { kind: 'addFrame' },
      { kind: 'addFrame' },
      {
        kind: 'setTags',
        tags: [
          { name: 'walk', from: 1, to: 2, direction: 'forward' },
          { name: 'last', from: 3, to: 3, direction: 'pingpong' }
        ]
      }
    )
    sprite = apply(sprite, { kind: 'addFrame', index: 0 })
    expect(sprite.tags.map(tag => [tag.from, tag.to])).toEqual([
      [2, 3],
      [4, 4]
    ])
    sprite = apply(sprite, { kind: 'removeFrame', frameId: sprite.frames[4]!.id })
    expect(sprite.tags.map(tag => tag.name)).toEqual(['walk'])
    expect(
      applySpriteEdit(sprite, {
        kind: 'setTags',
        tags: [{ name: 'bad', from: 0, to: 9, direction: 'forward' }]
      })
    ).toBeNull()
  })

  it('removes and moves frames, keeping at least one', () => {
    const sprite = apply(createSprite(8, 8, [new TiledImage(8, 8)]), { kind: 'addFrame' })
    const moved = apply(sprite, { kind: 'moveFrame', frameId: 'f1', index: 1 })
    expect(moved.frames.map(frame => frame.id)).toEqual([sprite.frames[1]!.id, 'f1'])
    const removed = apply(moved, { kind: 'removeFrame', frameId: 'f1' })
    expect(removed.cels.size).toBe(0)
    expect(
      applySpriteEdit(removed, { kind: 'removeFrame', frameId: removed.frames[0]!.id })
    ).toBeNull()
  })
})

describe('canvas edits', () => {
  it('resizes around an anchor, keeping linked cels linked', () => {
    const image = new TiledImage(10, 10)
    paint(image, 0, 0, RED)
    const sprite = apply(
      createSprite(10, 10, [image]),
      { kind: 'addFrame', copyFrom: 'f1', linked: true },
      { kind: 'resizeCanvas', width: 20, height: 14, anchor: { x: 0.5, y: 1 } }
    )
    const first = getCel(sprite, 'l1', 'f1')!.image
    expect([sprite.width, sprite.height, first.width, first.height]).toEqual([20, 14, 20, 14])
    expect(first.get(5, 4)).toBe(RED)
    expect(getCel(sprite, 'l1', sprite.frames[1]!.id)!.image).toBe(first)
    expect(
      applySpriteEdit(sprite, {
        kind: 'resizeCanvas',
        width: 20,
        height: 14,
        anchor: { x: 0, y: 0 }
      })
    ).toBeNull()
  })

  it('refuses cels of the wrong size', () => {
    expect(
      applySpriteEdit(createSprite(8, 8), {
        kind: 'setCel',
        layerId: 'l1',
        frameId: 'f1',
        image: new TiledImage(9, 8)
      })
    ).toBeNull()
  })

  it('rotates every cel and swaps the size', () => {
    const image = new TiledImage(4, 2)
    paint(image, 3, 0, RED)
    const sprite = apply(createSprite(4, 2, [image]), { kind: 'rotate', turns: 1 })
    expect([sprite.width, sprite.height]).toEqual([2, 4])
    expect(getCel(sprite, 'l1', 'f1')!.image.get(1, 3)).toBe(RED)
    const back = apply(sprite, { kind: 'rotate', turns: 3 })
    expect(getCel(back, 'l1', 'f1')!.image.equals(image)).toBe(true)
  })
})
