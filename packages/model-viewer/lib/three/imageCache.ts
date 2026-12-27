/**
 * Decoded texture images shared by every model in the window: studio tabs,
 * thumbnails and agent renders of the same texture decode it once. Hosts key
 * texture URLs by content (the IDE's asset store makes one blob URL per path
 * and content fingerprint), so a URL is a content address. Each model wraps
 * the shared image in its own `Texture`, so disposing one leaves the others.
 */
import { ImageLoader } from 'three'

/** Images kept after their last use; older ones are decoded again on demand. */
const LIMIT = 64

const images = new Map<string, Promise<HTMLImageElement>>()

/** The decoded image at `url`, from the cache when it was decoded before. */
export function loadSharedImage(url: string): Promise<HTMLImageElement> {
  const cached = images.get(url)
  if (cached) {
    // Most recently used last.
    images.delete(url)
    images.set(url, cached)
    return cached
  }
  const loading = new ImageLoader().loadAsync(url)
  images.set(url, loading)
  loading.catch(() => {
    if (images.get(url) === loading) images.delete(url)
  })
  while (images.size > LIMIT) images.delete(images.keys().next().value!)
  return loading
}
