import { openEntity } from '@salplabs/pyrosome/entity'
import type { Camera, Object3D } from '@salplabs/scene'
import { EntityDrawList } from './entityDrawList'

/** One offscreen target per capture sequence. Copy before returning control
 * to the browser, which can discard the presented drawing buffer. */
export async function openEntityCapture(width: number, height: number, transparent: boolean) {
  const surface = document.createElement('canvas')
  surface.width = width
  surface.height = height
  let lost = false
  const pass = await openEntity(surface, transparent, () => {
    lost = true
  })
  const list = new EntityDrawList()
  return {
    get lost() {
      return lost
    },
    draw(root: Object3D, camera: Camera, refreshPose = false) {
      pass.draw(list.collect(root, camera, refreshPose))
      return surface
    },
    dispose() {
      pass.dispose()
    }
  }
}
