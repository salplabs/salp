import { StudioDelta } from '../../app/features/texture/model/texturePixels'
import { createPixelPatchHistory } from '../../app/features/texture/pixelHistory'
import { encodeTextureFile } from '../../app/features/texture/textureEncode'
import { decodeImageBytes, encodeImageBytes } from '../../app/shared/image/imageCodec'

let responses = 0
const NativeWorker = window.Worker
window.Worker = class extends NativeWorker {
  constructor(...args) {
    super(...args)
    this.addEventListener('message', event => {
      if (event.data?.pixels) responses++
    })
  }
}
const frame = () => new Promise(resolve => requestAnimationFrame(() => resolve(performance.now())))
window.measure = async function (size, extension, threaded) {
  const path = 'blocks/bench.' + extension
  const imageData = new ImageData(size, size)
  const data = imageData.data
  for (let i = 0; i < data.length; i += 4) {
    data[i] = i >>> 2
    data[i + 1] = i >>> 10
    data[i + 2] = i >>> 18
    data[i + 3] = i >>> 8
  }
  const history = createPixelPatchHistory()
  const before = { imageData }
  const after = new StudioDelta(
    before,
    [0, size - 1].map(y => ({
      rect: { x: 1, y, width: 1, height: 1 },
      pixels: Uint32Array.of(0x00443322)
    })),
    1
  )
  history.push({ before, after })
  const signal = new AbortController().signal
  const prior = responses
  let last = await frame()
  const start = last
  let finished = false,
    worst = 0
  const monitor = (async () => {
    do {
      const t = await frame()
      worst = Math.max(worst, t - last)
      last = t
    } while (!finished)
  })()
  const result = threaded
    ? encodeTextureFile(path, after, signal)
    : encodeImageBytes(path, after.imageData)
  const dispatch = performance.now() - start
  const bytes = await result
  const elapsed = performance.now() - start
  finished = true
  await monitor
  if (threaded && responses === prior) throw Error('Worker fell back')
  const decoded = await decodeImageBytes(path, bytes)
  const expected = after.imageData.data
  for (let i = 0; i < expected.length; i++)
    if (decoded.data[i] !== expected[i]) throw Error('Changed sample ' + i)
  if (expected[4] !== 34 || expected[expected.length - size * 4 + 4] !== 34 || expected[7] !== 0)
    throw Error('Lost linked pixels')
  return { dispatch, elapsed, worst, bytes: bytes.length }
}
