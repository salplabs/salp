import { createRoot } from '@solidjs/signals'
import * as three from 'three'
import { expect, it } from 'vite-plus/test'
import { createParticlePicking } from './runtime/particlePicking'

it('picks a particle anywhere on its sprite, and small ones near their center', () => {
  const camera = new three.PerspectiveCamera(50, 1, 0.1, 1000)
  camera.position.set(0, 0, 100)
  camera.updateMatrixWorld()
  const particle = (id: number, x: number, size: number) => ({
    id,
    worldPosition: new three.Vector3(x, 0, 0),
    size: new three.Vector2(size, size)
  })
  // A big sprite in the middle and a small one near its right edge.
  const particles = [particle(1, 0, 10), particle(2, 8, 0.5)]
  const host = {
    clientWidth: 1000,
    clientHeight: 1000,
    getBoundingClientRect: () => ({ left: 0, top: 0 })
  }
  createRoot(dispose => {
    const picking = createParticlePicking({
      three: () => three as never,
      scene: () => null,
      camera: () => camera as never,
      host: () => host as never,
      effect: () => ({ particles }) as never,
      picked: () => null,
      path: () => null
    })
    const at = (clientX: number) => picking.pickAt({ clientX, clientY: 500 } as PointerEvent)
    // About 10.7 pixels per unit: the big one reaches 107 pixels, the small one sits at 586.
    expect(at(500)).toBe(1)
    expect(at(400)).toBe(1)
    expect(at(586)).toBe(2)
    expect(at(380)).toBeNull()
    dispose()
  })
})
