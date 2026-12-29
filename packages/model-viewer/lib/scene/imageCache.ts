import { loadImage } from '@salpland/pyrosome/image'
import type { EntityImage, PixelRect } from '@salpland/pyrosome/entity'

/** Texture ownership stays with the host. GPU storage belongs to the pass. */
export type ModelTexture = {
  image: EntityImage
  version: number
  dirty?: PixelRect & { base: number }
  dispose?(): void
}

export function paintTexture(image: ImageData) {
  const { data, width, height } = image
  return {
    image: { data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength), width, height },
    version: 0
  }
}

// Content-addressed URLs allow overlapping loads to share one decode.
// Keep a bounded set of weak references so closing the last model can
// release the pixels even if no more models are opened.
const images = new Map<string, Promise<HTMLImageElement> | WeakRef<HTMLImageElement>>()
export function loadSharedImage(url: string): Promise<HTMLImageElement> {
  const cached = images.get(url)
  if (cached instanceof Promise) return cached
  const live = cached?.deref()
  if (live) return Promise.resolve(live)
  const loading = loadImage(url)
  images.set(url, loading)
  loading.then(
    image => {
      if (images.get(url) === loading) images.set(url, new WeakRef(image))
    },
    () => {
      if (images.get(url) === loading) images.delete(url)
    }
  )
  while (images.size > 64) images.delete(images.keys().next().value!)
  return loading
}

// A renderer that missed a previous flush must upload the full image.
// Adjacent brush events share one mutable rectangle until the next draw.
export function markPaint(texture: ModelTexture, dirty?: PixelRect) {
  const { width, height } = texture.image
  const l = dirty ? Math.max(0, Math.floor(dirty.left)) : 0,
    t = dirty ? Math.max(0, Math.floor(dirty.top)) : 0
  const r = dirty ? Math.min(width, Math.ceil(dirty.right)) : width,
    b = dirty ? Math.min(height, Math.ceil(dirty.bottom)) : height
  if (!(r > l && b > t)) return
  const region = (texture.dirty ??= { base: texture.version, left: 0, top: 0, right: 0, bottom: 0 })
  if (region.base === texture.version) {
    region.left = l
    region.top = t
    region.right = r
    region.bottom = b
  } else {
    region.left = Math.min(l, region.left)
    region.top = Math.min(t, region.top)
    region.right = Math.max(r, region.right)
    region.bottom = Math.max(b, region.bottom)
  }
  texture.version++
  return region
}
export function paintRegion(texture: ModelTexture, last: number | undefined) {
  const region = texture.dirty
  if (!region) return
  const contiguous = region.base === last && region.base !== texture.version
  region.base = texture.version
  return contiguous ? region : undefined
}
