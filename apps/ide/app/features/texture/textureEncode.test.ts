import { afterEach, expect, it, vi } from 'vitest'
import { makeImageData } from '@salpland/asset-source/imageData'
import { decodeImageBytes } from '~/shared/image/imageCodec'
import { encodeTextureFile } from './textureEncode'
import { StudioDelta } from './model/texturePixels'
import { createPixelPatchHistory } from './pixelHistory'

afterEach(() => vi.unstubAllGlobals())

it('recovers original pixels when a host blocks worker construction', async () => {
  vi.stubGlobal(
    'Worker',
    class {
      constructor() {
        throw Error('blocked')
      }
    }
  )
  const imageData = makeImageData(512, 512)
  imageData.data.set([121, 34, 56, 0])
  const bytes = await encodeTextureFile('test.tga', { imageData }, new AbortController().signal)
  expect((await decodeImageBytes('test.tga', bytes)).data.slice(0, 4)).toEqual(
    imageData.data.slice(0, 4)
  )
})

it('terminates an interrupted encode without detaching the history cursor', async () => {
  const controller = new AbortController()
  const terminate = vi.fn()
  const start = { imageData: makeImageData(512, 512) }
  const history = createPixelPatchHistory()
  const delta = new StudioDelta(
    start,
    [{ rect: { x: 1, y: 0, width: 1, height: 1 }, pixels: Uint32Array.of(42) }],
    1
  )
  history.push({ before: start, after: delta })
  const cursor = delta.readPixels()
  let sent: Uint8ClampedArray | undefined
  vi.stubGlobal(
    'Worker',
    class {
      terminate = terminate
      postMessage(job: { image: ImageData }, transfer: Transferable[]) {
        sent = structuredClone(job, { transfer }).image.data
        controller.abort()
      }
    }
  )
  await expect(encodeTextureFile('test.png', delta, controller.signal)).rejects.toMatchObject({
    name: 'AbortError'
  })
  expect(terminate).toHaveBeenCalledOnce()
  expect(sent?.[4]).toBe(42)
  expect(cursor.data[4]).toBe(42)
  expect(delta.previous).toBe(start)
  history.undo()
  expect(delta.readPixels().data[4]).toBe(42)
})

it('gives each save its own worker and releases it', async () => {
  const workers: Encoder[] = []
  class Encoder {
    terminate = vi.fn()
    onmessage?: (event: { data: { bytes: Uint8Array } }) => void
    constructor() {
      workers.push(this)
    }
    postMessage({ image }: { image: ImageData }) {
      this.onmessage?.({ data: { bytes: Uint8Array.of(image.data[0]!) } })
    }
  }
  vi.stubGlobal('Worker', Encoder)
  const save = (n: number, size: number) => {
    const imageData = makeImageData(size, size)
    imageData.data[0] = n
    return encodeTextureFile('sample.png', { imageData }, new AbortController().signal)
  }
  const saved = await Promise.all([save(3, 512), save(4, 512)])
  expect(saved.map(bytes => bytes[0])).toEqual([3, 4])
  expect(workers).toHaveLength(2)
  for (const worker of workers) expect(worker.terminate).toHaveBeenCalledOnce()
  // A small texture is encoded before a worker would have started.
  expect((await decodeImageBytes('sample.png', await save(5, 256))).data[0]).toBe(5)
  expect(workers).toHaveLength(2)
})
