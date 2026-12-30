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
  const imageData = makeImageData(256, 256)
  imageData.data.set([121, 34, 56, 0])
  const bytes = await encodeTextureFile('test.tga', { imageData }, new AbortController().signal)
  expect((await decodeImageBytes('test.tga', bytes)).data.slice(0, 4)).toEqual(
    imageData.data.slice(0, 4)
  )
})

it('terminates an interrupted encode without detaching the history cursor', async () => {
  const controller = new AbortController()
  const terminate = vi.fn()
  const start = { imageData: makeImageData(256, 256) }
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

it('reuses one encoder between edits, isolates concurrent saves and releases it on idle or abort', async () => {
  vi.useFakeTimers()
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
  const first = new AbortController(),
    second = new AbortController()
  const run = (n: number, controller: AbortController) => {
    const imageData = makeImageData(256, 256)
    imageData.data[0] = n
    return encodeTextureFile('sample.png', { imageData }, controller.signal)
  }
  try {
    expect((await run(1, first))[0]).toBe(1)
    expect((await run(2, second))[0]).toBe(2)
    expect(workers).toHaveLength(1)
    first.abort()
    expect(workers[0]!.terminate).not.toHaveBeenCalled()
    const result = await Promise.all([run(3, second), run(4, second)])
    expect(result.map(bytes => bytes[0])).toEqual([3, 4])
    expect(workers).toHaveLength(2)
    expect(workers[1]!.terminate).toHaveBeenCalledOnce()
    expect(workers[0]!.onmessage).toBeNull()
    await vi.advanceTimersByTimeAsync(2000)
    expect(workers[0]!.terminate).toHaveBeenCalledOnce()
    expect((await run(5, second))[0]).toBe(5)
    expect(workers).toHaveLength(3)
    second.abort()
    expect(workers[2]!.terminate).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    first.abort()
    second.abort()
    vi.useRealTimers()
  }
})
