import { pngRuns, tgaRuns } from './textureRuns'
import initPng, { encode } from '@jsquash/png/codec/pkg/squoosh_png.js'
import pngUrl from '@jsquash/png/codec/pkg/squoosh_png_bg.wasm?url'

const profile = import.meta.env.MODE === 'texture-bench'
const now = () => performance.timeOrigin + performance.now()
self.onmessage = async ({
  data
}: MessageEvent<{ format: string; image: ImageData; returnPixels: boolean }>) => {
  const arrival = profile ? now() : 0
  const { format, image, returnPixels } = data
  try {
    const { width, height } = image
    const input = new Uint8Array(image.data.buffer)
    const compact = format === 'png' ? pngRuns(image) : tgaRuns(image)
    const scanned = profile ? now() : 0
    const png = !compact && format === 'png' ? await initPng(pngUrl) : null
    const ready = profile ? now() : 0
    const bytes =
      compact ??
      (png
        ? encode(input, width, height, 8)
        : (await (await import('@lunapaint/tga-codec')).encodeTga({ data: input, width, height }))
            .data)
    const transfer: Transferable[] = [bytes.buffer as ArrayBuffer]
    if (returnPixels) transfer.push(image.data.buffer as ArrayBuffer)
    const stages = profile
      ? { arrival, scanned, ready, encoded: now(), wasm: png?.memory.buffer.byteLength ?? 0 }
      : undefined
    self.postMessage({ bytes, pixels: returnPixels ? image.data : undefined, stages }, { transfer })
  } catch {
    self.postMessage(null)
  }
}
