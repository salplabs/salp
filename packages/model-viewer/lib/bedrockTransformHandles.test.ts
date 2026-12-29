import {
  Mesh,
  OrthographicCamera,
  Object3D,
  PerspectiveCamera,
  Scene,
  Vector3
} from '@salpland/scene'
import { describe, expect, it } from 'vite-plus/test'
import { BedrockTransformHandles } from './bedrockTransformHandles'
import { bedrockToViewerPosition } from './core/math'

describe('Bedrock transform handles', () => {
  it.each(['translate', 'scale'])(
    'aligns visible %s handles and hit targets with authored positive axes',
    mode => {
      const controls = new BedrockTransformHandles(new PerspectiveCamera())
      controls.setMode(mode as 'translate' | 'scale')
      controls.attach(new Object3D())
      const handles = controls.getHelper().children as Mesh[]
      for (const axis of ['X', 'Y', 'Z', 'XY', 'XZ', 'YZ']) {
        const parts = handles.filter(part => part.name === axis)
        expect(parts.length).toBeGreaterThan(0)
        for (const part of parts) {
          part.geometry.computeBoundingBox()
          const box = part.geometry.boundingBox!
          if (axis.includes('X')) expect(box.max.x).toBeLessThan(0.02)
          if (axis.includes('Y')) expect(box.min.y).toBeGreaterThan(-0.02)
          if (axis.includes('Z')) expect(box.min.z).toBeGreaterThan(-0.02)
        }
      }
      controls.dispose()
    }
  )
  it('picks the mirrored X handle and dragging outward increases authored X', () => {
    const camera = new PerspectiveCamera(70, 1, 0.1, 1000)
    camera.position.set(-10, 10, -10)
    camera.lookAt(0, 0, 0)
    camera.updateMatrixWorld()
    const controls = new BedrockTransformHandles(camera)
    controls.setMode('translate')
    controls.setSpace('world')
    const target = new Object3D()
    const scene = new Scene()
    scene.add(target, controls.getHelper())
    controls.attach(target)
    scene.updateMatrixWorld(true)
    const handle = controls.getHelper().children.find(entry => entry.name === 'X') as Mesh
    handle.geometry.computeBoundingBox()
    const start = handle.geometry
      .boundingBox!.getCenter(new Vector3())
      .applyMatrix4(handle.matrixWorld)
    const pointer = (point: Vector3, button: number) => {
      const projected = point.clone().project(camera)
      return { x: projected.x, y: projected.y, button }
    }
    controls.pointerHover(pointer(start, 0))
    expect(controls.axis).toBe('X')
    scene.updateMatrixWorld(true)
    controls.pointerDown(pointer(start, 0))
    controls.pointerMove(pointer(start.clone().add(new Vector3(-1, 0, 0)), -1))
    expect(target.position.x).toBeCloseTo(-1)
    expect(bedrockToViewerPosition(target.position.toArray())[0]).toBeCloseTo(1)
    controls.pointerUp(pointer(start, 0))
  })

  it.each([
    new PerspectiveCamera(70, 1, 0.1, 1000),
    new OrthographicCamera(-7, 7, 7, -7, 0.1, 1000)
  ])('drags planes, scales and rotates with $type', camera => {
    camera.position.z = 10
    const controls = new BedrockTransformHandles(camera)
    const target = new Object3D()
    const parent = new Object3D()
    parent.scale.setScalar(2)
    parent.add(target)
    controls.attach(target)
    const size = controls.getHelper().scale.x
    function point(x: number, y: number) {
      const p = new Vector3(x * size, y * size, 0).project(camera)
      return { x: p.x, y: p.y, button: 0 }
    }
    function drag(axis: string, x: number, y: number, u: number, v: number) {
      controls.pointerDown(point(x, y))
      expect(controls.axis).toBe(axis)
      controls.sync()
      controls.pointerMove(point(u, v))
      controls.pointerUp(point(u, v))
      expect(controls.dragging).toBe(false)
    }
    controls.setTranslationSnap(0.25)
    drag('XY', -0.19, 0.19, -0.19 - 0.53 / size, 0.19 + 0.76 / size)
    expect(target.position.toArray()).toEqual([-0.25, 0.375, 0])
    target.position.setScalar(0)
    controls.setMode('scale')
    controls.setScaleSnap(0.25)
    drag('X', -0.5, 0, -0.74, 0)
    expect(target.scale.toArray()).toEqual([1.5, 1, 1])
    drag('XYZ', 0, 0, 0.24, 0.24)
    expect(target.scale.toArray()).toEqual([2.25, 1.5, 1.5])
    controls.setMode('rotate')
    controls.setRotationSnap(Math.PI / 4)
    drag('Z', 0.35, 0.35, -0.34, 0.36)
    expect(target.rotation.z).toBeCloseTo(Math.PI / 2)
    controls.setSpace('local')
    controls.setMode('translate')
    drag('X', 0, -0.5, 0, -0.5 - 0.53 / size)
    expect(target.position.y).toBeCloseTo(-0.25)
    controls.dispose()
  })
})
