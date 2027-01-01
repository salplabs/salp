import { expect, it } from 'vite-plus/test'
import { SpriteViews, changeBounds } from './spriteViews'
import { SpriteDocument } from './spriteDocument'
import { createSprite } from './spriteEdits'
import { TiledImage } from './tiledImage'

it('drains batched strokes once per view, preserving full redraws and disposal', () => {
  const views = new SpriteViews()
  const fast = views.open(),
    slow = views.open()
  const point = { x: 1, y: 2, width: 1, height: 1 }
  expect(fast.take('a')).toBeUndefined()
  slow.take('a')
  views.redraw(point)
  expect(fast.take('a')).toEqual(point)
  views.redraw({ ...point, x: 12 })
  views.redraw(null)
  expect(slow.take('a')).toEqual({ ...point, width: 12 })
  expect(fast.take('a')).toEqual({ ...point, x: 12 })
  expect(slow.take('a')).toBeNull()
  fast.dispose()
  views.redraw(undefined)
  views.redraw(point)
  expect(fast.take('a')).toBeNull()
  expect(slow.take('a')).toBeUndefined()
  expect(slow.take('b')).toBeUndefined()
  slow.dispose()
})

it('updates linked thumbnails on commit, undo and redo, leaving other frames and layers alone', () => {
  const linked = new TiledImage(64, 64)
  const doc = new SpriteDocument(createSprite(64, 64, [linked, new TiledImage(64, 64), linked]))
  doc.apply({ kind: 'addLayer' })
  const views = new SpriteViews()
  const [a, b, c, d] = Array.from({ length: 4 }, () => views.open(true))
  const layer = doc.sprite.layers[1]!
  a!.take('f1')
  b!.take('f2')
  c!.take('f3')
  d!.take('f1', layer)
  const stroke = doc.begin('stroke')
  stroke.pixels('l1', 'f1')!.set(33, 8, 0xffffffff)
  const rect = { x: 33, y: 8, width: 1, height: 1 }
  views.redraw(rect)
  expect(a!.take('f1')).toBeNull()
  for (const step of [() => stroke.commit(), () => doc.undo(), () => doc.redo()]) {
    const change = step()!
    views.publish(changeBounds(change), change)
    expect(a!.take('f1')).toEqual(rect)
    expect(b!.take('f2')).toBeNull()
    expect(c!.take('f3')).toEqual(rect)
    expect(d!.take('f1', layer)).toBeNull()
  }
  const change = doc.apply({ kind: 'addLayer' })!
  views.publish(changeBounds(change), change)
  expect(b!.take('f2')).toBeUndefined()
})
