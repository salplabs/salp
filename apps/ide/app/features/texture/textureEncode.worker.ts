import { encodeImageBytes } from '~/shared/image/imageCodec'

self.onmessage = async ({
  data
}: MessageEvent<{ path: string; image: ImageData; returnPixels: boolean }>) => {
  const { path, image, returnPixels } = data
  try {
    const bytes = await encodeImageBytes(path, image)
    const transfer: Transferable[] = [bytes.buffer as ArrayBuffer]
    if (returnPixels) transfer.push(image.data.buffer as ArrayBuffer)
    self.postMessage({ bytes, pixels: returnPixels ? image.data : undefined }, { transfer })
  } catch {
    // Let the host retry with its own codec and report the original file error.
    self.postMessage(null)
  }
}
