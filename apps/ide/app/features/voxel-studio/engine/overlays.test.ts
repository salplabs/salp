import { describe, expect, it } from 'vitest'
import * as three from '@salplabs/scene'
import { createOverlays, type StudioAnnotation } from './overlays'
import type { VoxelRenderer } from './voxelRenderer'

function fixture() {
  const root = new three.Group()
  const overlays = createOverlays({ three, overlays: root } as unknown as VoxelRenderer)
  const annotations = root.children.find(child => child.renderOrder === 8)!
  return { root, overlays, annotations }
}

function annotation(x: number, extra: Partial<StudioAnnotation> = {}): StudioAnnotation {
  return {
    box: { min: { x, y: 0, z: 0 }, max: { x: x + 1, y: 0, z: 2 } },
    color: 0xff0000,
    ...extra
  }
}

const instances = (group: three.Object3D) =>
  group.children.filter(child => child instanceof three.InstancedMesh)

describe('studio annotations', () => {
  it('draws every annotation with the same four objects across hovers', () => {
    const { overlays, annotations } = fixture()
    const items = Array.from({ length: 200 }, (_, x) =>
      annotation(x, { fill: 0.35, xray: true, arrow: { x: 1, y: 0, z: 0 } })
    )
    overlays.setAnnotations(items)
    const objects = [...annotations.children]
    const geometries = objects.map(object => (object as three.Mesh).geometry)
    expect(objects).toHaveLength(4)
    overlays.setAnnotations(items.with(3, { ...items[3]!, color: 0xffffff, fill: 0.55 }))
    expect(annotations.children).toEqual(objects)
    expect(objects.map(object => (object as three.Mesh).geometry)).toEqual(geometries)
    overlays.setAnnotations([])
    expect(annotations.children.every(object => !object.visible)).toBe(true)
    overlays.dispose()
  })

  it('writes outlines, hidden lines, fills and arrowheads in place', () => {
    const { overlays, annotations } = fixture()
    overlays.setAnnotations([
      annotation(0),
      annotation(10, { fill: 0.25, xray: true, arrow: { x: 0, y: 0, z: -1 }, arrowLength: 2 })
    ])
    const [outline, hidden] = annotations.children.filter(
      child => child instanceof three.LineSegments
    )
    const [fill, head] = instances(annotations)
    expect(outline!.geometry.drawRange.count).toBe(24 * 2 + 2)
    expect(hidden!.geometry.drawRange.count).toBe(24)
    const position = outline!.geometry.getAttribute('position')
    const box = new three.Box3()
    for (let index = 0; index < 24; index++)
      box.expandByPoint(new three.Vector3().fromBufferAttribute(position, index))
    expect(box.min.toArray().map(value => +value.toFixed(3))).toEqual([-0.015, -0.015, -0.015])
    expect(box.max.toArray().map(value => +value.toFixed(3))).toEqual([2.015, 1.015, 3.015])
    // Twelve distinct axis-aligned edges.
    const edges = new Set<string>()
    for (let index = 0; index < 24; index += 2) {
      const from = new three.Vector3().fromBufferAttribute(position, index)
      const to = new three.Vector3().fromBufferAttribute(position, index + 1)
      expect(to.clone().sub(from).toArray().filter(Boolean)).toHaveLength(1)
      edges.add(`${from.toArray()}:${to.toArray()}`)
    }
    expect(edges.size).toBe(12)
    // The arrow shaft follows the last outline.
    expect(new three.Vector3().fromBufferAttribute(position, 48).toArray()).toEqual([11, 0.5, 1.5])
    expect(new three.Vector3().fromBufferAttribute(position, 49).toArray()).toEqual([11, 0.5, -0.5])

    expect([fill!.count, head!.count]).toEqual([1, 1])
    const color = fill!.geometry.getAttribute('color')
    expect([color.getX(0), color.getY(0), color.getW(0)]).toEqual([1, 0, 0.25])
    const matrix = new three.Matrix4()
    matrix.fromArray(fill!.instanceMatrix.array, 0)
    expect(new three.Vector3().setFromMatrixPosition(matrix).toArray()).toEqual([11, 0.5, 1.5])
    expect(new three.Vector3().setFromMatrixScale(matrix).x).toBeCloseTo(2.02)
    matrix.fromArray(head!.instanceMatrix.array, 0)
    const up = new three.Vector3(0, 1, 0).transformDirection(matrix)
    expect(up.toArray().map(value => Math.round(value) + 0)).toEqual([0, 0, -1])
    overlays.dispose()
    expect(annotations.children).toHaveLength(0)
  })
})

describe('ghost preview', () => {
  it('positions and colors cells, reusing its buffers until it must grow', () => {
    const { root, overlays } = fixture()
    const cells = [
      { x: 1, y: 2, z: 3 },
      { x: -4, y: 0, z: 0 }
    ]
    overlays.setGhost(cells, [0xff0000, 0x0000ff])
    const [ghost] = instances(root)
    expect(ghost!.count).toBe(2)
    const matrix = new three.Matrix4()
    matrix.fromArray(ghost!.instanceMatrix.array, 16)
    expect(matrix).toEqual(
      new three.Matrix4().fromArray([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -3.5, 0.5, 0.5, 1])
    )
    const color = ghost!.geometry.getAttribute('color')
    expect([...color.array.slice(0, 6)]).toEqual([1, 0, 0, 0, 0, 1])
    overlays.setGhost(cells, 0x00ff00)
    expect(instances(root)).toEqual([ghost])
    expect([...color.array.slice(0, 6)]).toEqual([0, 1, 0, 0, 1, 0])
    overlays.setGhost(
      Array.from({ length: 300 }, (_, x) => ({ x, y: 0, z: 0 })),
      0
    )
    expect(instances(root)).toHaveLength(1)
    expect(instances(root)[0]).not.toBe(ghost)
    overlays.setGhost([], 0)
    expect(instances(root)[0]!.visible).toBe(false)
    overlays.dispose()
    expect(instances(root)).toHaveLength(0)
  })
})
