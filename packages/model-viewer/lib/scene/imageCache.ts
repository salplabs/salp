import { loadImage } from '@salpland/pyrosome/image'
import type { EntityImage } from '@salpland/pyrosome/entity'

/** Texture ownership stays with the host. GPU storage belongs to the pass. */
export type ModelTexture = { image: EntityImage; version: number; dispose?(): void }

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
