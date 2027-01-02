import { expect, it, vi } from 'vite-plus/test'
import {
  BufferAttribute,
  BufferGeometry,
  Group,
  LineBasicMaterial,
  LineSegments,
  Matrix4
} from '@salplabs/scene'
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
  expect(guides.heldBytes()).toBe(3 * 2 * 20 * 2)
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
  expect(guides.heldBytes()).toBe(0)
  expect(draw()).toEqual([4, 5, 6])
  guides.dispose()
})

// Fixture for attributes backed by a shared stream supplied by a caller.
class InterleavedBuffer extends BufferAttribute {}
class InterleavedBufferAttribute extends BufferAttribute {
  constructor(
    readonly data: InterleavedBuffer,
    size: number,
    readonly offset: number
  ) {
    super(data.array, size)
  }
  override get version() {
    return this.data.version
  }
  override get count() {
    return this.data.count
  }
  override getX(i: number) {
    return this.array[i * this.data.itemSize + this.offset]!
  }
  override getY(i: number) {
    return this.array[i * this.data.itemSize + this.offset + 1]!
  }
  override getZ(i: number) {
    return this.array[i * this.data.itemSize + this.offset + 2]!
  }
}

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
