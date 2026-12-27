import { Mesh, Object3D, PerspectiveCamera, Scene, Vector3 } from 'three'
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js'
import { describe, expect, it } from 'vite-plus/test'
import { configureBedrockTransformHandles } from './bedrockTransformHandles'
import { bedrockToViewerPosition } from './core/math'

describe('Bedrock transform handles', () => {
  it.each(['translate', 'scale'])(
    'aligns visible %s handles and hit targets with authored positive axes',
    mode => {
      const controls = new TransformControls(new PerspectiveCamera())
      configureBedrockTransformHandles(controls)
      const gizmo = (
        controls as unknown as {
          _gizmo: {
            gizmo: Record<string, { children: Mesh[] }>
            picker: Record<string, { children: Mesh[] }>
          }
        }
      )._gizmo
      for (const family of [gizmo.gizmo, gizmo.picker]) {
        for (const axis of ['X', 'Y', 'Z']) {
          const handles = family[mode]!.children.filter(handle => handle.name === axis)
          expect(handles.length).toBeGreaterThan(0)
          for (const handle of handles) {
            handle.geometry.computeBoundingBox()
            const bounds = handle.geometry.boundingBox!
            const index = ['X', 'Y', 'Z'].indexOf(axis)
            if (axis === 'X') {
              expect(bounds.max.x).toBeLessThan(0.02)
              expect(bounds.min.x).toBeLessThan(-0.2)
            } else {
              expect(bounds.min.getComponent(index)).toBeGreaterThan(-0.02)
              expect(bounds.max.getComponent(index)).toBeGreaterThan(0.2)
            }
          }
        }
        for (const plane of ['XY', 'XZ']) {
          for (const handle of family[mode]!.children.filter(handle => handle.name === plane)) {
            handle.geometry.computeBoundingBox()
            expect(handle.geometry.boundingBox!.max.x).toBeLessThan(0)
          }
        }
      }
      const positions = gizmo.gizmo[mode]!.children.map(handle => [
        ...handle.geometry.getAttribute('position').array
      ])
      configureBedrockTransformHandles(controls)
      expect(
        gizmo.gizmo[mode]!.children.map(handle => [
          ...handle.geometry.getAttribute('position').array
        ])
      ).toEqual(positions)
    }
  )

  it('picks the mirrored X handle and dragging outward increases authored X', () => {
    const camera = new PerspectiveCamera(70, 1, 0.1, 1000)
    camera.position.set(-10, 10, -10)
    camera.lookAt(0, 0, 0)
    camera.updateMatrixWorld()
    const controls = new TransformControls(camera)
    configureBedrockTransformHandles(controls)
    controls.setMode('translate')
    controls.setSpace('world')
    const target = new Object3D()
    const scene = new Scene()
    scene.add(target, controls.getHelper())
    controls.attach(target)
    scene.updateMatrixWorld(true)
    const gizmo = (
      controls as unknown as { _gizmo: { picker: { translate: { children: Mesh[] } } } }
    )._gizmo
    const handle = gizmo.picker.translate.children.find(entry => entry.name === 'X')!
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
})
