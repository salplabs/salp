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
      camera.update(controls, 1000, orthographic)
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
