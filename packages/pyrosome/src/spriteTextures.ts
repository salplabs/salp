import type { SpriteImage } from './billboards'

/** One immutable upload per live image on a surface. Emitters own their
 * instance streams independently and release the image with the last batch. */
export function spriteTextures<T>(
  upload: (image: SpriteImage) => T,
  destroy: (texture: T) => void
) {
  const live = new Map<SpriteImage, { texture: T; users: number }>()
  return {
    acquire(image: SpriteImage) {
      let entry = live.get(image)
      if (!entry) live.set(image, (entry = { texture: upload(image), users: 0 }))
      entry.users++
      return entry.texture
    },
    release(image: SpriteImage) {
      const entry = live.get(image)
      if (entry && --entry.users === 0) {
        live.delete(image)
        destroy(entry.texture)
      }
    },
    dispose() {
      for (const entry of live.values()) destroy(entry.texture)
      live.clear()
    }
  }
}
