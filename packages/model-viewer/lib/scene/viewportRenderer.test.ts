import { expect, it, vi } from 'vite-plus/test'
import {
  BufferAttribute,
  BufferGeometry,
  Group,
  InterleavedBuffer,
  InterleavedBufferAttribute,
  LineBasicMaterial,
  LineSegments,
  Matrix4
} from '@salpland/scene'
import { GuideList } from './viewportRenderer'

it('retains unrelated guide uploads across insertions, removals and changed drawing order', () => {
  const scene = new Group()
  const guides = new GuideList()
  const geometry = new BufferGeometry().setAttribute(
    'position',
    new BufferAttribute(new Float32Array(6), 3)
  )
  const a = new LineSegments(geometry, new LineBasicMaterial())
  const b = new LineSegments(geometry, new LineBasicMaterial())
  const c = new LineSegments(geometry, new LineBasicMaterial())
  scene.add(a, b, c)
  const order: number[] = []
  let allocated = 0
  const release = vi.fn()
  const update = vi.fn()
  const surface = {
    primitive() {
      const slot = allocated++
      return {
        draw() {
          order.push(slot)
        },
        dispose() {
          release(slot)
        },
        update
      }
    }
  }
  function draw() {
    order.length = 0
    guides.collect(scene)
    guides.draw(surface, new Matrix4())
    return order
  }
  expect(draw()).toEqual([0, 1, 2])
  a.visible = false
  expect(draw()).toEqual([1, 2])
  expect(release).toHaveBeenCalledWith(0)
  c.renderOrder = -1
  expect(draw()).toEqual([2, 1])
  a.visible = true
  expect(draw()).toEqual([2, 3, 1])
  expect(allocated).toBe(4)
  expect(update).not.toHaveBeenCalled()
  geometry.attributes.position!.needsUpdate = true
  draw()
  expect(update).toHaveBeenCalledTimes(3)
  guides.dispose()
  expect(release).toHaveBeenCalledTimes(4)
  expect(draw()).toEqual([4, 5, 6])
  guides.dispose()
})

it('tracks interleaved color and position edits without re-creating the draw', () => {
  const data = new InterleavedBuffer(new Float32Array(12), 6)
  const geometry = new BufferGeometry()
    .setAttribute('position', new InterleavedBufferAttribute(data, 3, 0))
    .setAttribute('color', new InterleavedBufferAttribute(data, 3, 3))
  const line = new LineSegments(geometry, new LineBasicMaterial({ vertexColors: true }))
  const guides = new GuideList()
  const update = vi.fn()
  const surface = { primitive: vi.fn(() => ({ draw() {}, dispose() {}, update })) }
  const matrix = new Matrix4()
  for (let i = 0; i < 3; i++) {
    if (i === 1) {
      data.array[3] = 1
      data.needsUpdate = true
    }
    guides.collect(line)
    guides.draw(surface, matrix)
  }
  expect(surface.primitive).toHaveBeenCalledOnce()
  expect(update).toHaveBeenCalledOnce()
  guides.dispose()
})
