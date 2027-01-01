import { describe, expect, it } from 'vite-plus/test'
import { compositeFrame } from './composite'
import { packRgba } from './packedColor'
import { getCel } from './sprite'
import { SpriteDocument } from './spriteDocument'
import { createSprite } from './spriteEdits'
import { TILE_BYTES, TiledImage } from './tiledImage'
import { randomRgba } from './testImages'

const RED = packRgba(255, 0, 0)

function document(width = 64, height = 64) {
  return new SpriteDocument(
    createSprite(width, height, [TiledImage.fromRgba(width, height, randomRgba(width, height, 3))])
  )
}

function pixels(doc: SpriteDocument, frameId = 'f1') {
  return compositeFrame(doc.sprite, frameId)
}

describe('SpriteDocument', () => {
  it('paints live and undoes and redoes a stroke as one step', () => {
    const doc = document()
    const before = pixels(doc)
    const gesture = doc.begin('Brush')
    const edit = gesture.pixels('l1', 'f1')!
    for (let x = 0; x < 64; x++) edit.set(x, 10, RED)
    expect(pixels(doc)[10 * 64 + 5]).toBe(RED)
    const change = gesture.commit()!
    expect(change.structure).toBe(false)
    expect(change.pixels[0]!.bounds).toEqual({ x: 0, y: 10, width: 64, height: 1 })
    const after = pixels(doc)
    expect(doc.undoLabel).toBe('Brush')
    doc.undo()
    expect(pixels(doc)).toEqual(before)
    doc.redo()
    expect(pixels(doc)).toEqual(after)
    expect(doc.revision).toBe(3)
  })

  it('records nothing for a gesture that changed nothing', () => {
    const doc = document()
    const gesture = doc.begin('Brush')
    const edit = gesture.pixels('l1', 'f1')!
    edit.set(1, 1, RED)
    edit.restore(1, 1)
    expect(gesture.commit()).toBeNull()
    expect(doc.canUndo).toBe(false)
    expect(doc.revision).toBe(0)
  })

  it('cancels pixels and structure together', () => {
    const doc = document()
    const sprite = doc.sprite
    const before = pixels(doc)
    const gesture = doc.begin('Paste')
    gesture.apply({ kind: 'addLayer' })
    gesture.pixels('l1', 'f1')!.fillRect({ x: 0, y: 0, width: 64, height: 64 }, RED)
    gesture.pixels(doc.sprite.layers[1]!.id, 'f1')!.set(0, 0, RED)
    gesture.cancel()
    expect(doc.sprite).toBe(sprite)
    expect(pixels(doc)).toEqual(before)
    expect(doc.canUndo).toBe(false)
  })

  it('undoes structure and pixels of one gesture together', () => {
    const doc = document()
    const gesture = doc.begin('New layer and paint')
    gesture.apply({ kind: 'addLayer' })
    const layer = doc.sprite.layers[1]!.id
    gesture.pixels(layer, 'f1')!.set(3, 3, RED)
    const change = gesture.commit()!
    expect(change.structure).toBe(true)
    doc.undo()
    expect(doc.sprite.layers).toHaveLength(1)
    doc.redo()
    expect(getCel(doc.sprite, layer, 'f1')!.image.get(3, 3)).toBe(RED)
  })

  it('creates a cel on first paint and removes it on undo', () => {
    const doc = new SpriteDocument(createSprite(16, 16))
    const gesture = doc.begin('Brush')
    gesture.pixels('l1', 'f1')!.set(0, 0, RED)
    gesture.commit()
    expect(doc.sprite.cels.size).toBe(1)
    doc.undo()
    expect(doc.sprite.cels.size).toBe(0)
  })

  it('paints linked cels together', () => {
    const doc = document()
    doc.apply({ kind: 'addFrame', copyFrom: 'f1', linked: true })
    const second = doc.sprite.frames[1]!.id
    const gesture = doc.begin('Brush')
    expect(gesture.pixels('l1', second)).toBe(gesture.pixels('l1', 'f1'))
    gesture.pixels('l1', second)!.set(0, 0, RED)
    gesture.commit()
    expect(pixels(doc, 'f1')[0]).toBe(RED)
  })

  it('will not paint locked or reference layers', () => {
    const doc = document()
    doc.apply({ kind: 'updateLayer', layerId: 'l1', props: { locked: true } })
    const gesture = doc.begin('Brush')
    expect(gesture.pixels('l1', 'f1')).toBeNull()
    expect(gesture.pixels('missing', 'f1')).toBeNull()
    gesture.cancel()
    doc.apply({ kind: 'updateLayer', layerId: 'l1', props: { locked: false, kind: 'reference' } })
    expect(doc.begin('Brush').pixels('l1', 'f1')).toBeNull()
  })

  it('keeps one gesture open at a time and blocks undo while it is', () => {
    const doc = document()
    doc.apply({ kind: 'addLayer' })
    const gesture = doc.begin('Drag')
    expect(() => doc.begin('Other')).toThrow()
    expect(doc.undo()).toBeNull()
    gesture.commit()
    expect(doc.canUndo).toBe(true)
  })

  it('ends a gesture for good, so a late write cannot reach the next undo step', () => {
    const doc = document()
    const first = doc.begin('Drag 1')
    const edit = first.pixels('l1', 'f1')!
    edit.set(0, 0, RED)
    first.commit()
    const second = doc.begin('Drag 2')
    expect(() => edit.set(1, 1, RED)).toThrow()
    expect(() => first.pixels('l1', 'f1')).toThrow()
    second.pixels('l1', 'f1')!.set(2, 2, RED)
    second.commit()
    doc.undo()
    expect(pixels(doc)[0]).toBe(RED)
    expect(pixels(doc)[2 * 64 + 2]).not.toBe(RED)
  })

  it('clears redo on a new change', () => {
    const doc = document()
    doc.apply({ kind: 'addLayer' })
    doc.undo()
    expect(doc.canRedo).toBe(true)
    doc.apply({ kind: 'addFrame' })
    expect(doc.canRedo).toBe(false)
  })

  it('returns null for refused edits without recording them', () => {
    const doc = document()
    expect(doc.apply({ kind: 'removeLayer', layerId: 'l1' })).toBeNull()
    expect(doc.canUndo).toBe(false)
  })

  it('charges only distinct tiles kept by a structural edit', () => {
    const image = TiledImage.fromRgba(32, 32, randomRgba(32, 32))
    const doc = new SpriteDocument(createSprite(32, 32, [image]))
    doc.apply({ kind: 'addFrame', copyFrom: 'f1', linked: true })
    doc.apply({ kind: 'addFrame', copyFrom: 'f1' })
    expect(doc.historyBytes).toBe(0)
    doc.apply({ kind: 'rotate', turns: 1 })
    expect(doc.historyBytes).toBe(TILE_BYTES * 2)
    doc.undo()
    doc.apply({ kind: 'setCel', layerId: 'l1', frameId: 'f1', image: null })
    expect(doc.historyBytes).toBe(0)
  })

  it('counts the intermediate image kept by a patch between rotations', () => {
    const image = TiledImage.fromRgba(64, 64, randomRgba(64, 64))
    const doc = new SpriteDocument(createSprite(64, 64, [image]))
    const gesture = doc.begin('Rotate, paint and rotate')
    gesture.apply({ kind: 'rotate', turns: 1 })
    gesture.pixels('l1', 'f1')!.set(0, 0, RED)
    gesture.apply({ kind: 'rotate', turns: 1 })
    gesture.commit()
    // Four old tiles, four intermediate tiles and the one replaced by painting.
    expect(doc.historyBytes).toBe(TILE_BYTES * 9)
  })

  it('counts images retained by rotations against the undo budget', () => {
    const image = TiledImage.fromRgba(32, 32, randomRgba(32, 32))
    const doc = new SpriteDocument(createSprite(32, 32, [image]), { byteBudget: TILE_BYTES })
    doc.apply({ kind: 'rotate', turns: 1 })
    const first = pixels(doc)
    doc.apply({ kind: 'rotate', turns: 1 })
    doc.undo()
    expect(pixels(doc)).toEqual(first)
    expect(doc.canUndo).toBe(false)
  })

  it('trims the oldest steps past the limit or byte budget', () => {
    const limited = new SpriteDocument(createSprite(8, 8), { limit: 3 })
    for (let step = 0; step < 5; step++) limited.apply({ kind: 'addFrame' })
    let undone = 0
    while (limited.undo()) undone++
    expect(undone).toBe(3)

    const budget = new SpriteDocument(createSprite(256, 32), { byteBudget: TILE_BYTES * 4 })
    for (let column = 0; column < 8; column++) {
      const gesture = budget.begin('Fill')
      gesture.pixels('l1', 'f1')!.fillRect({ x: column * 32, y: 0, width: 32, height: 32 }, RED)
      gesture.commit()
    }
    expect(budget.historyBytes).toBeLessThanOrEqual(TILE_BYTES * 4)
    undone = 0
    while (budget.undo()) undone++
    expect(undone).toBe(4)
  })
})

it('replays folded steps and rejects discarded revisions without changing the sprite', () => {
  const dropped: number[] = []
  const doc = new SpriteDocument(document().sprite, {
    limit: 2,
    contentRevision: 42,
    discardUndoBefore: revision => dropped.push(revision)
  })
  const changes: number[] = []
  const changed = () => changes.push(doc.contentRevision)
  doc.apply({ kind: 'addLayer' })
  const first = doc.contentRevision
  doc.apply({ kind: 'addLayer' })
  const second = doc.contentRevision
  doc.apply({ kind: 'addLayer' })
  const third = doc.contentRevision
  expect(dropped).toEqual([first])
  expect(doc.moveTo(42, changed)).toBe(false)
  expect(doc.contentRevision).toBe(third)
  expect(doc.moveTo(first, changed)).toBe(true)
  expect(doc.moveTo(third, changed)).toBe(true)
  expect(changes).toEqual([second, first, second, third])
  doc.undo()
  doc.apply({ kind: 'addLayer' })
  expect(doc.contentRevision).toBeGreaterThan(third)
  expect(doc.moveTo(third, changed)).toBe(false)
  expect(doc.sprite.layers).toHaveLength(4)
})
