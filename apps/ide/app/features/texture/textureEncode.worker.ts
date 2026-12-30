import type { ImageFormat } from '@salpland/image-codec'

const profile = import.meta.env.MODE === 'texture-bench'
const now = () => performance.timeOrigin + performance.now()
self.onmessage = async ({
  data
}: MessageEvent<{ format: ImageFormat; image: ImageData; returnPixels: boolean }>) => {
  const arrival = profile ? now() : 0
  const { format, image, returnPixels } = data
  try {
    // A static import would await its module before this handler exists.
    const { encodeImage } = await import('@salpland/image-codec')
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
