import { expect, it, vi } from 'vite-plus/test'
import { OrthographicCamera, PerspectiveCamera } from '@salplabs/scene'
import { ViewportOrbit } from './viewportOrbit'

function setup(
  camera: PerspectiveCamera | OrthographicCamera = new PerspectiveCamera(90, 1, 0.1, 1000)
) {
  const canvas = Object.assign(new EventTarget(), {
    style: { touchAction: 'auto' },
    clientHeight: 100,
    setPointerCapture: vi.fn()
  })
  camera.position.set(0, 0, 10)
  const changed = vi.fn(),
    start = vi.fn()
  const orbit = new ViewportOrbit(camera, canvas as unknown as HTMLCanvasElement, changed, start)
  function pointer(type: string, x: number, y: number, id = 1, button = 0) {
    canvas.dispatchEvent(
      Object.assign(new Event(type), { clientX: x, clientY: y, pointerId: id, button })
    )
  }
  return { orbit, canvas, camera, changed, start, pointer }
}
/** Draws until the camera rests and returns how many frames that took. */
function settle(orbit: ViewportOrbit) {
  let frames = 1
  while (orbit.step(1 / 60)) if (++frames > 100) throw new Error('The camera never rests.')
  return frames
}
it('requests a redraw for a camera snap unless the host draws it', () => {
  const { orbit, changed } = setup()
  orbit.update()
  expect(changed).toHaveBeenCalledOnce()
  orbit.update(false)
  expect(changed).toHaveBeenCalledOnce()
  orbit.dispose()
})
it('comes to rest after a drag, and stops at once when a view is set', () => {
  const { orbit, pointer, camera } = setup()
  expect(orbit.step(1 / 60)).toBe(false)
  pointer('pointerdown', 0, 0)
  pointer('pointermove', 25, 10)
  expect(settle(orbit)).toBeGreaterThan(5)
  pointer('pointermove', 50, 10)
  expect(orbit.step(1 / 60)).toBe(true)
  orbit.update()
  const { x } = camera.position
  expect(orbit.step(1 / 60)).toBe(false)
  expect(camera.position.x).toBe(x)
  orbit.dispose()
})
it('orbits, pans and cancels input while a transform handle owns the pointer', () => {
  const { camera, orbit, pointer, changed, start, canvas } = setup()
  pointer('pointerdown', 0, 0)
  pointer('pointermove', 25, 0)
  expect(camera.position.z).toBe(10)
  settle(orbit)
  expect(camera.position.x).toBeCloseTo(-10)
  expect(camera.position.z).toBeCloseTo(0)
  expect(start).toHaveBeenCalledOnce()
  orbit.enabled = false
  pointer('pointermove', 50, 0)
  orbit.enabled = true
  pointer('pointermove', 75, 0)
  expect(changed).toHaveBeenCalledOnce()
  pointer('pointerdown', 0, 0, 2, 2)
  pointer('pointermove', 10, 10, 2)
  expect(orbit.target.y).toBeCloseTo(2)
  expect(camera.position.distanceTo(orbit.target)).toBeCloseTo(10)
  orbit.dispose()
  expect(canvas.style.touchAction).toBe('auto')
  pointer('pointermove', 15, 10, 2)
  expect(changed).toHaveBeenCalledTimes(2)
})
it('pinches around the midpoint and resumes orbit after lifting one finger', () => {
  const { camera, orbit, pointer } = setup()
  pointer('pointerdown', 0, 0)
  pointer('pointerdown', 10, 0, 2)
  pointer('pointermove', 20, 0, 2)
  expect(camera.position.distanceTo(orbit.target)).toBeCloseTo(5)
  expect(orbit.target.x).toBeCloseTo(-0.5)
  pointer('pointerup', 0, 0)
  pointer('pointermove', 45, 0, 2)
  settle(orbit)
  expect(camera.position.x).toBeCloseTo(-5.5)
  orbit.dispose()
})
it('updates orthographic projection and scales pan by the visible span', () => {
  const camera = new OrthographicCamera(-4, 4, 4, -4)
  const { orbit, pointer } = setup(camera)
  orbit.zoom(0.5)
  expect(camera.projectionMatrix.elements[0]).toBeCloseTo(0.5)
  expect(camera.position.z).toBe(10)
  pointer('pointerdown', 0, 0, 1, 2)
  pointer('pointermove', 25, 0)
  expect(orbit.target.x).toBeCloseTo(-1)
  orbit.dispose()
})
it('integrates equal damping over one 60 Hz frame and two 120 Hz frames', () => {
  const a = setup(),
    b = setup()
  for (const { orbit } of [a, b]) {
    orbit.rotate(1, 0.25)
  }
  a.orbit.step(1 / 60)
  b.orbit.step(1 / 120)
  b.orbit.step(1 / 120)
  expect(a.camera.position.distanceTo(b.camera.position)).toBeLessThan(1e-10)
  a.orbit.dispose()
  b.orbit.dispose()
})
