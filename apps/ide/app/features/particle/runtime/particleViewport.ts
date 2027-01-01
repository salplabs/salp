import type { Camera, Scene } from '@salplabs/scene'
import { ViewportRenderer } from '@salplabs/model-viewer/scene'
import type { ParticleRuntime } from '@salplabs/particle-renderer'

export async function openParticleViewport(canvas: HTMLCanvasElement, lost: () => void) {
  const viewport = new ViewportRenderer(canvas, { antialias: true, share: false, lost })
  await viewport.ready
  return {
    setSize(width: number, height: number) {
      viewport.setPixelRatio(window.devicePixelRatio || 1)
      viewport.setSize(width, height)
    },
    render(scene: Scene, camera: Camera, runtime: ParticleRuntime) {
      scene.updateMatrixWorld()
      viewport.render(scene, camera, runtime)
    },
    park: () => viewport.rest(),
    dispose() {
      viewport.dispose()
    }
  }
}
export type ParticleViewport = Awaited<ReturnType<typeof openParticleViewport>>
