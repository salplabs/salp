import type { ParticleBoundsVisitor } from '@salplabs/particle-renderer'
import { createRoot } from '@solidjs/signals'
import * as three from '@salplabs/scene'
import { expect, it } from 'vite-plus/test'
import { createParticlePicking } from './runtime/particlePicking'

it('picks a particle anywhere on its sprite, and small ones near their center', () => {
  const camera = new three.PerspectiveCamera(50, 1, 0.1, 1000)
  camera.position.set(0, 0, 100)
  camera.updateMatrixWorld()
  const effect = {
    visitParticleBounds(visit: ParticleBoundsVisitor) {
      visit(1, 0, 0, 0, 10)
      visit(2, 8, 0, 0, 0.5)
      visit(3, 0, 0, 101, 100)
    }
  }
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
      effect: () => effect as never,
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
