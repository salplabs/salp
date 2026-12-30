import { makeImageData } from '@salpland/asset-source/imageData'
import { encodeImageBytes, extensionOf } from '~/shared/image/imageCodec'
import { StudioDelta } from './model/texturePixels'
import type { TextureResourceState } from './textureEditorResource'

type Encoded = { bytes: Uint8Array; pixels?: Uint8ClampedArray }

// Copy in short tasks. Structured-cloning a full 2048² buffer in postMessage
// alone can block a throttled renderer for more than a frame.
async function copyForTransfer(state: TextureResourceState, signal: AbortSignal) {
  const read = () => (state instanceof StudioDelta ? state.readPixels() : state.imageData)
  const { width, height } = read()
  const data = new Uint8ClampedArray(width * height * 4)
  const chunk = 512 * 1024
  let start = performance.now()
  for (let offset = 0; offset < data.length; offset += chunk) {
    if (offset && performance.now() - start >= 2) {
      const tasks = (globalThis as { scheduler?: { yield?(): Promise<void> } }).scheduler
      await (tasks?.yield?.() ?? new Promise<void>(resolve => setTimeout(resolve, 0)))
      signal.throwIfAborted()
      start = performance.now()
    }
    // A view could have moved to another revision while we yielded.
    data.set(read().data.subarray(offset, offset + chunk), offset)
  }
  return { width, height, data }
}

/** A file still needs every pixel. Transfer a copy of the live cursor to the
 * encoder, then transfer its copy back as this revision's immutable strip.
 * JPEG uses the browser's existing asynchronous canvas codec. */
export async function encodeTextureFile(
  path: string,
  state: TextureResourceState,
  signal: AbortSignal
) {
  const delta = state instanceof StudioDelta ? state : undefined
  const source = delta ?? state.imageData
  const extension = extensionOf(path)
  if (
    typeof Worker !== 'undefined' &&
    // Below this, encoding takes less time than starting a worker.
    source.width * source.height >= 512 * 512 &&
    (extension === 'png' || extension === 'tga')
  ) {
    let worker: Worker | undefined
    const { promise, resolve } = Promise.withResolvers<Encoded | null>()
    const stop = () => resolve(null)
    signal.throwIfAborted()
    try {
      worker = new Worker(new URL('./textureEncode.worker.ts', import.meta.url), {
        type: 'module',
        name: extension
      })
      worker.onmessage = event => resolve(event.data)
      worker.onmessageerror = stop
      worker.onerror = event => {
        event.preventDefault()
        stop()
      }
      signal.addEventListener('abort', stop, { once: true })
      const image = await copyForTransfer(state, signal)
      const { width, height } = image
      worker.postMessage({ format: extension, image, returnPixels: !!delta?.previous }, [
        image.data.buffer
      ])
      const result = await promise
      if (result) {
        if (result.pixels) delta?.settle(makeImageData(width, height, result.pixels))
        return result.bytes
      }
    } catch {
      // Worker construction or structured cloning may be blocked by the host.
    } finally {
      signal.removeEventListener('abort', stop)
      worker?.terminate()
    }
    signal.throwIfAborted()
  }
  return encodeImageBytes(path, state.imageData)
}
