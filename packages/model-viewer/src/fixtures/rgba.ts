import type { ModelTexture } from '../scene/imageCache'

/** Raw model and billboard pixels for DOM-free tests. */
export function rgba(width: number, height: number, data = new Uint8Array(width * height * 4)) {
  return {
    image: { data, width, height },
    version: 0,
    dispose: undefined as ModelTexture['dispose']
  }
}
