import initPng, { encode } from '@jsquash/png/codec/pkg/squoosh_png.js'
import pngUrl from '@jsquash/png/codec/pkg/squoosh_png_bg.wasm?url'

// Overlap PNG startup with the host's interruptible copy. TGA-only jobs
// never fetch the PNG WebAssembly module.
const initial = self.name === 'png' ? initPng(pngUrl).catch(() => null) : null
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
    const png = format === 'png' ? ((await initial) ?? (await initPng(pngUrl))) : null
    const tga = png ? null : await import('@lunapaint/tga-codec')
    const ready = profile ? now() : 0
    const bytes = png
      ? encode(input, width, height, 8)
      : (await tga!.encodeTga({ data: input, width, height })).data
    const transfer: Transferable[] = [bytes.buffer as ArrayBuffer]
    if (returnPixels) transfer.push(image.data.buffer as ArrayBuffer)
    const stages = profile
      ? { arrival, ready, encoded: now(), wasm: png?.memory.buffer.byteLength ?? 0 }
      : undefined
    self.postMessage({ bytes, pixels: returnPixels ? image.data : undefined, stages }, { transfer })
  } catch {
    self.postMessage(null)
  }
}
