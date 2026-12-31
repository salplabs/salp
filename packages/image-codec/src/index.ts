/** PNG and TGA files to and from RGBA. Transparent pixels keep their color. */
import { makeImageData } from '@salpland/asset-source/imageData'
import { codecModule } from './codecModule'

export type ImageFormat = 'png' | 'tga'

/** Exports of `crates/image_codec_wasm`. */
interface Codec {
  memory: WebAssembly.Memory
  allocate(length: number): number
  encode(input: number, length: number, width: number, tga: boolean): number
  decode(input: number, length: number, tga: boolean): number
}

let module: WebAssembly.Module | undefined
let instance: Codec | undefined

function call(
  input: Uint8Array | Uint8ClampedArray,
  run: (codec: Codec, at: number, length: number) => number
) {
  module ??= codecModule()
  const codec = (instance ??= new WebAssembly.Instance(module).exports as unknown as Codec)
  // A trap leaves the instance unusable.
  instance = undefined
  const at = codec.allocate(input.length) >>> 0
  if (!at) throw new Error('The image is too large.')
  new Uint8Array(codec.memory.buffer, at, input.length).set(input)
  const result = run(codec, at, input.length) >>> 0
  // Only now, because the call can replace the buffer.
  const { buffer } = codec.memory
  const [start, length, width, height] = new Uint32Array(buffer, result, 4)
  const bytes = new Uint8Array(buffer, start, length).slice()
  // Memory never shrinks, so a large image takes its instance with it.
  if (buffer.byteLength <= 4 << 20) instance = codec
  if (!width) throw new Error(`Could not read the image: ${new TextDecoder().decode(bytes)}.`)
  return { bytes, width, height: height! }
}

export function decodeImage(format: ImageFormat, file: Uint8Array): ImageData {
  const { bytes, width, height } = call(file, (codec, at, length) =>
    codec.decode(at, length, format === 'tga')
  )
  return makeImageData(width, height, new Uint8ClampedArray(bytes.buffer))
}

export function encodeImage(
  format: ImageFormat,
  { width, height, data }: Pick<ImageData, 'width' | 'height' | 'data'>
): Uint8Array<ArrayBuffer> {
  if (!data.length || data.length !== width * height * 4) throw new Error('The image is empty.')
  return call(data, (codec, at, length) => codec.encode(at, length, width, format === 'tga')).bytes
}
