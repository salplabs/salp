import type { ImageFormat } from '@salpland/image-codec'

const profile = import.meta.env.MODE === 'texture-bench'
const now = () => performance.timeOrigin + performance.now()
// Loads while the host still copies the pixels. A static import would await its
// module before the handler below exists.
const codec = import('@salpland/image-codec')
// The handler reports a failure.
codec.catch(() => {})

self.onmessage = async ({
  data
}: MessageEvent<{ format: ImageFormat; image: ImageData; returnPixels: boolean }>) => {
  const arrival = profile ? now() : 0
  const { format, image, returnPixels } = data
  try {
    const { encodeImage } = await codec
    const ready = profile ? now() : 0
    const bytes = encodeImage(format, image)
    const transfer: Transferable[] = [bytes.buffer]
    if (returnPixels) transfer.push(image.data.buffer as ArrayBuffer)
    const stages = profile ? { arrival, ready, encoded: now() } : undefined
    self.postMessage({ bytes, pixels: returnPixels ? image.data : undefined, stages }, { transfer })
  } catch {
    self.postMessage(null)
  }
}
