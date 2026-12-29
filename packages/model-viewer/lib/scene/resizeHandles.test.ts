import { Group, PerspectiveCamera, Ray, Raycaster, Vector3 } from '@salpland/scene'
import { describe, expect, it } from 'vite-plus/test'
import { closestLineParameter, ResizeHandles } from './resizeHandles'

describe('face resize handles', () => {
  const setup = (cameraAt = new Vector3(14, 10, 6)) => {
    const parent = new Group()
    const handles = new ResizeHandles()
    handles.attach(parent, new Vector3(0, 0, 0))
    parent.updateMatrixWorld(true)
    const camera = new PerspectiveCamera()
    camera.position.copy(cameraAt)
    camera.lookAt(0, 0, 0)
    camera.updateMatrixWorld()
    handles.updateScale(camera)
    return { handles, camera }
  }

  it('keeps its size on screen: arms grow with the camera distance, not the cube', () => {
    // Arms come out of the centre, so a tiny cube is as easy to grab as a big one.
    const near = setup().handles.axisLine({ axis: 0, side: 1 })
    expect(near.origin.x).toBeGreaterThan(1)
    const far = setup(new Vector3(28, 20, 12)).handles.axisLine({
      axis: 0,
      side: 1
    })
    expect(far.origin.x).toBeCloseTo(near.origin.x * 2)
  })

  it('tells which arm a ray hits, on either side', () => {
    const { handles } = setup()
    for (const handle of [
      { axis: 0, side: 1 },
      { axis: 0, side: -1 },
      { axis: 2, side: -1 }
    ] as const) {
      const tip = handles.axisLine(handle).origin
      const from = tip.clone().add(new Vector3(0, 20, 0))
      expect(handles.pick(new Raycaster(from, new Vector3(0, -1, 0)))).toEqual(handle)
    }
    const line = handles.axisLine({ axis: 0, side: -1 })
    expect(line.direction.toArray()).toEqual([1, 0, 0])
    expect(line.scale).toBe(1)
    handles.dispose()
  })

  it('hides the arms that point at the camera, but not the one being dragged', () => {
    const { handles, camera } = setup(new Vector3(0, 20, 0))
    // Across the top arm's tip, from the side.
    const tip = handles.axisLine({ axis: 1, side: 1 }).origin
    const across = new Raycaster(new Vector3(20, tip.y * 0.8, 0), new Vector3(-1, 0, 0))
    expect(handles.pick(across)).toBeNull()
    handles.setActive({ axis: 1, side: 1 }, 0)
    handles.updateScale(camera)
    expect(handles.pick(across)).toEqual({ axis: 1, side: 1 })
    handles.dispose()
  })

  it('pulls the dragged arm out by the drag and lights it', () => {
    const { handles, camera } = setup()
    const before = handles.axisLine({ axis: 0, side: 1 }).origin.x
    expect(handles.setHovered({ axis: 0, side: 1 })).toBe(true)
    expect(handles.setHovered({ axis: 0, side: 1 })).toBe(false)
    handles.setActive({ axis: 0, side: 1 }, 2)
    handles.updateScale(camera)
    expect(handles.axisLine({ axis: 0, side: 1 }).origin.x).toBeCloseTo(before + 2)
    handles.dispose()
  })

  it('finds how far along an axis a ray passes closest', () => {
    // A ray straight down through x = 3 meets the X axis at 3.
    const ray = new Ray(new Vector3(3, 10, 0), new Vector3(0, -1, 0))
    expect(closestLineParameter(ray, new Vector3(0, 0, 0), new Vector3(1, 0, 0))).toBeCloseTo(3)
    // Looking straight down the axis gives no drag.
    const along = new Ray(new Vector3(0, 0, 10), new Vector3(0, 0, -1))
    expect(closestLineParameter(along, new Vector3(), new Vector3(0, 0, 1))).toBe(0)
  })
})
