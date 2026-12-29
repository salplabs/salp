import { it, expect } from 'vite-plus/test'
import { orbit, OrbitCamera } from '@salpland/pyrosome/orbit'
import { Matrix4, OrthographicCamera, PerspectiveCamera } from '@salpland/scene'

it('matches orbit projection and depth for perspective and orthographic previews', () => {
  const canvas = {
    width: 870,
    height: 512,
    style: {},
    addEventListener() {},
    removeEventListener() {}
  } as unknown as HTMLCanvasElement
  const controls = orbit(canvas, () => {}, 70)
  const camera = new OrbitCamera()
  for (const direction of [
    [0, 0, 1],
    [1, 0.3, -1],
    [-0.2, 1, 0.05]
  ] as const) {
    controls.frame(-5, 9, 13, 64, direction)
    for (const orthographic of [true, false]) {
      camera.update(controls, 1000, 1 / 60, orthographic)
      const aspect = canvas.width / canvas.height,
        half = 64 * Math.tan((35 * Math.PI) / 180)
      const reference = orthographic
        ? new OrthographicCamera(-half * aspect, half * aspect, half, -half, -1000, 1000)
        : new PerspectiveCamera(70, aspect, 0.01, 1000)
      reference.position.fromArray(camera.matrixWorld.elements, 12)
      reference.lookAt(-5, 9, 13)
      reference.updateMatrixWorld()
      const clip = new Matrix4().multiplyMatrices(
        reference.projectionMatrix,
        reference.matrixWorldInverse
      )
      for (let i = 0; i < 16; i++) expect(camera.clip[i]).toBeCloseTo(clip.elements[i]!, 4)
      expect(camera.matrixWorld.elements[15]).toBe(1)
    }
  }
  controls.dispose()
})

it('glides as far in the same time at 60 and at 120 Hz', () => {
  const turn = (rate: number) => {
    const canvas = Object.assign(new EventTarget(), {
      width: 100,
      height: 100,
      clientHeight: 100,
      style: {},
      setPointerCapture() {}
    }) as unknown as HTMLCanvasElement
    const controls = orbit(canvas, () => {})
    for (const [type, clientX] of [
      ['pointerdown', 0],
      ['pointermove', 25]
    ] as const)
      canvas.dispatchEvent(
        Object.assign(new Event(type), { clientX, clientY: 0, pointerId: 1, button: 0 })
      )
    const out = new Float32Array(16)
    for (let frame = 0; frame < rate / 20; frame++) controls.write(out, 1 / rate)
    controls.dispose()
    return out
  }
  const [slow, fast] = [turn(60), turn(120)]
  expect(slow[0]).toBeLessThan(0.99)
  slow.forEach((value, index) => expect(fast[index]).toBeCloseTo(value, 5))
})
